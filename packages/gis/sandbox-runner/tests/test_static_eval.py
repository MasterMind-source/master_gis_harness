"""Closed artifact parsing and pinned host admission."""
from hashlib import sha256
from importlib.util import find_spec
import json
from math import sqrt
from pathlib import Path
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "host"))
import gpu
import static_eval as worker


def tensor(dtype="F32", shape=(2,), data=struct.pack("<ff", 1, -2)):
    header = json.dumps({"layer.weight": dict(dtype=dtype, shape=list(shape), data_offsets=[0, len(data)])}).encode()
    return len(header).to_bytes(8, "little") + header + data


def blob(key, data):
    assert len(data) < 128
    tag = key << 3 | 2
    return (bytes([tag]) if tag < 128 else bytes([tag % 128 | 128, tag // 128])) + bytes([len(data)]) + data


def vision_graph(channels, operation=b"Identity"):
    """Encode a small opset 17 NCHW graph using only protobuf wire fields."""
    shape = b"".join(blob(1, bytes([8, dim])) for dim in (1, channels, 2, 2))
    tensor_type = blob(1, b"\x08\x01" + blob(2, shape))
    node = blob(1, b"images") + blob(2, b"scores") + blob(4, operation)
    graph = (blob(1, node) + blob(2, b"vision") + blob(11, blob(1, b"images") + blob(2, tensor_type)) +
             blob(12, blob(1, b"scores") + blob(2, tensor_type)))
    return b"\x08\x08" + blob(7, graph) + blob(8, b"\x10\x11")


def publication(task, split, model):
    return dict(driver=dict(task=task, exportFormat="onnx", splitSha256=split),
                splitSha256=split, files=[dict(path="model.onnx", sha256=model)])


def vision_assets():
    rows = [dict(id=key, block=[index, 0]) for index, key in enumerate(("train1", "train2", "val", "test"))]
    return dict(manifest=publication("continuous_regression", "b"*64, "a"*64),
                split=dict(train=rows[:2], val=rows[2:3], test=rows[3:]),
                rasters=np.array([[[[1, 4], [3, 6]]], [[[99, 7], [88, 10]]]], dtype=np.float32),
                labels=np.array([[[0, 2], [4, 5]], [[2, 8], [5, 7]]], dtype=np.float32),
                mask=np.array([[[1, 1], [0, 1]], [[1, 1], [1, 0]]], dtype=bool),
                windows=[dict(id="test", row=0, col=0), dict(id="test", row=0, col=1)])


def vision_request(task="continuous_regression"):
    return dict(operation="scoreHoldout", format="onnx", task=task,
                unit="K" if task == "continuous_regression" else "1", modelSha256="a" * 64, manifestSha256="c"*64,
                holdoutSha256={"split": "b"*64})


class VisionAssetTest(unittest.TestCase):
    def test_weights_have_static_readback_but_require_a_graph_for_scoring(self):
        self.assertEqual(worker.evaluate(tensor(), "safetensors")["tensorCount"], 1)
        with self.assertRaisesRegex(worker.Invalid, "VISION_GRAPH_REQUIRED"):
            worker.score_holdout(dict(vision_request(), format="safetensors"), tensor(), {})

    def test_missing_or_conflicting_training_split_never_reaches_inference(self):
        request, assets = vision_request(), vision_assets()
        manifest = assets["manifest"]
        for key in ("splitSha256", "driver"):
            incomplete = manifest.copy()
            del incomplete[key]
            with self.subTest(key=key), self.assertRaisesRegex(worker.Invalid, "SPLIT_MISMATCH"):
                worker.score_holdout(request, vision_graph(1), dict(assets, manifest=incomplete))
        manifest["driver"]["splitSha256"] = "0" * 64
        with self.assertRaisesRegex(worker.Invalid, "SPLIT_MISMATCH"):
            worker.score_holdout(request, vision_graph(1), assets)

    def test_host_rejects_a_score_without_matching_training_digest(self):
        request = vision_request()
        for digest in (None, "0" * 64):
            result = dict(evaluationMode="holdout_scored", splitSha256=digest)
            with self.subTest(digest=digest), self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
                gpu.check_holdout(result, request)

    def test_overlap_is_local_to_each_scene_and_respects_mask_holes(self):
        windows = [dict(id="a", row=0, col=0), dict(id="a", row=1, col=0), dict(id="b", row=1, col=0)]
        labels = np.ones((3, 2, 2))
        mask = np.ones(labels.shape, dtype=bool)
        mask[0, 1, 1] = False
        selected = dict(worker.unique_pixels(windows, labels, mask, {"a", "b"}))
        np.testing.assert_array_equal(selected[1], [[False, True], [True, True]])
        self.assertEqual([int(tile.sum()) for tile in selected.values()], [3, 3, 4])

    def test_invalid_shapes_masks_and_nonfinite_label_or_raster_refuse_before_inference(self):
        assets = vision_assets()
        for fields, code in [
            (dict(labels=assets["labels"][:, :1, :]), "INVALID_ARTIFACT"),
            (dict(rasters=assets["rasters"][:, 0]), "INVALID_ARTIFACT"),
            (dict(mask=np.full((2, 2, 2), 2)), "INVALID_ARTIFACT"),
            (dict(labels=np.full((2, 2, 2), np.nan)), "NONFINITE"),
            (dict(rasters=np.full((2, 1, 2, 2), np.inf)), "NONFINITE"),
        ]:
            with self.subTest(fields=fields.keys()), self.assertRaisesRegex(worker.Invalid, code):
                worker.score_holdout(vision_request(), vision_graph(1), dict(assets, **fields))


@unittest.skipUnless(find_spec("onnxruntime"), "Requires ONNX Runtime in the offline evaluator image")
class VisionONNXTest(unittest.TestCase):
    def test_discrete_logits_score_unique_valid_pixels(self):
        assets = vision_assets()
        foreground = np.array([[[0, 0], [0, 1]], [[0, 1], [0, 0]]], dtype=np.float32)
        assets.update(rasters=np.stack([1 - foreground, foreground], axis=1),
                      labels=np.array([[[0, 1], [-1, 1]], [[1, 0], [1, -1]]], dtype=np.int16))
        for task in ("semantic_segmentation", "change_detection"):
            with self.subTest(task=task):
                assets["manifest"] = publication(task, "b"*64, "a"*64)
                report = worker.score_holdout(vision_request(task), vision_graph(2), assets)
                self.assertEqual(report["uniqueValidPixels"], 4)
                self.assertEqual(report["metrics"], dict(miou=1/3, f1=0.5))

    def test_continuous_score_uses_embedded_graph_and_first_valid_prediction(self):
        request, assets = vision_request(), vision_assets()
        # Identity preserves the tile's prediction, including different estimates in the overlap.
        report = worker.score_holdout(request, vision_graph(1), assets)
        self.assertEqual((report["uniqueValidPixels"], report["unit"], report["pearsonRStatus"]), (4, "K", "ok"))
        for metric, expected in dict(rmse=sqrt(7/4), bias=0.75, ubrmse=sqrt(19/16), pearsonR=26.5/sqrt(771.75)).items():
            self.assertAlmostEqual(report["metrics"][metric], expected)
        assets.update({key: assets[key][::-1] for key in ("windows", "rasters", "labels", "mask")})
        self.assertEqual(worker.score_holdout(request, vision_graph(1), assets), report)

    def test_zero_variance_and_one_pixel_omit_pearson(self):
        for status in ("zero_variance_target", "zero_variance_prediction", "insufficient_samples"):
            assets = vision_assets()
            if status == "zero_variance_target":
                assets["labels"].fill(1)
            elif status == "zero_variance_prediction":
                assets["rasters"].fill(1)
            else:
                assets["mask"].fill(False)
                assets["mask"][0, 0, 0] = True
            with self.subTest(status=status):
                report = worker.score_holdout(vision_request(), vision_graph(1), assets)
                self.assertEqual(report["pearsonRStatus"], status)
                self.assertEqual(report["metrics"].keys(), {"bias", "rmse", "ubrmse"})

    def test_refuses_conflicts_unfrozen_windows_empty_masks_and_invalid_graph_results(self):
        for case, code in [("conflict", "INVALID_ARTIFACT"), ("scene", "INVALID_SPLIT"),
                           ("empty", "NO_VALID_SAMPLES"), ("shape", "ONNX_READBACK_FAILED"),
                           ("nonfinite", "NONFINITE")]:
            assets, graph = vision_assets(), vision_graph(1)
            if case == "conflict":
                assets["labels"][1, 0, 0] += 1
            elif case == "scene":
                assets["windows"][1]["id"] = "train1"
            elif case == "empty":
                assets["mask"].fill(False)
            elif case == "shape":
                graph = vision_graph(2)
            else:
                graph = vision_graph(1, b"Reciprocal")
                assets["rasters"][0, 0, 1, 0] = 0  # Even a masked prediction must be finite.
            with self.subTest(case=case), self.assertRaisesRegex(worker.Invalid, code):
                worker.score_holdout(vision_request(), graph, assets)

    def test_scores_pinned_onnx_through_host_and_worker_entry(self):
        with TemporaryDirectory() as stage, patch.object(gpu, "docker", return_value="") as docker:
            root = Path(stage)

            def ref(name, data):
                path = root / name
                path.write_bytes(data)
                return dict(path=name, sha256=sha256(data).hexdigest())

            def reader(_name, _cancelled):
                args = docker.call_args.args
                inputs, script = [arg.split("=", 1)[1].split(":", 1)[0] for arg in args if arg.startswith("--volume=")]
                return subprocess.check_output([sys.executable, *args[-5:-3], script, inputs, args[-1]], timeout=10)

            assets = vision_assets()
            holdout = {key: ref(key + ".json", json.dumps(assets[key]).encode()) for key in ("split", "windows")}
            for key in ("rasters", "labels", "mask"):
                np.save(root / (key + ".npy"), assets[key], allow_pickle=False)
                holdout[key] = ref(key + ".npy", (root / (key + ".npy")).read_bytes())
            model = ref("model.onnx", vision_graph(1))
            manifest = ref("manifest.json", json.dumps(publication("continuous_regression",
                                                                    holdout["split"]["sha256"], model["sha256"])).encode())
            with patch.object(gpu, "static_container_output", side_effect=reader):
                report = gpu.evaluate_static(root, model, operation="scoreHoldout", task="continuous_regression",
                                             unit="K", holdout=holdout, manifest=manifest)
            self.assertEqual((report["evaluationMode"], report["uniqueValidPixels"], report["pearsonRStatus"]),
                             ("holdout_scored", 4, "ok"))
            self.assertEqual(report["holdoutSha256"], {key: asset["sha256"] for key, asset in holdout.items()})
            self.assertAlmostEqual(report["metrics"]["rmse"], sqrt(7/4))


class StaticEvalTest(unittest.TestCase):
    def test_named_tensors_bind_names_dtype_and_shape(self):
        result = worker.evaluate(tensor(), "safetensors")
        self.assertEqual(result["tensorCount"], 1)
        self.assertEqual(result["tensorSchemaSha256"], worker.hash_json({"layer.weight": dict(dtype="F32", shape=[2])}))

    def test_rejects_nonfinite_encodings(self):
        for code, pack, vals in [
            ("F32", "<f", (float("nan"), float("inf"), -float("inf"))),
            ("F64", "<d", (float("nan"), float("inf"))),
            ("F16", "<e", (float("nan"), float("inf"))),
            ("BF16", "<H", (0x7f81, 0xff80)),
        ]:
            for value in vals:
                with self.subTest(code=code, value=value), self.assertRaisesRegex(worker.Invalid, "NONFINITE"):
                    worker.evaluate(tensor(code, (1,), struct.pack(pack, value)), "safetensors")

    def test_rejects_wrong_shapes_offsets_types_and_duplicate_header_keys(self):
        duplicate = b'{"x":{},"x":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}'
        for data in (tensor(shape=(3,)), tensor("OBJECT"), tensor() + b"x",
                     len(duplicate).to_bytes(8, "little") + duplicate + b"x"):
            with self.subTest(data=data[:128]), self.assertRaises(worker.Invalid):
                worker.evaluate(data, "safetensors")

    def test_accepts_integer_buffers_and_empty_tensor(self):
        for data in (tensor("I64", (1,), struct.pack("<q", 9)), tensor("F32", (0,), b"")):
            self.assertEqual(worker.evaluate(data, "safetensors")["tensorCount"], 1)

    def test_rejects_onnx_external_constants_and_nonfinite_payloads_before_inference(self):
        def inspect(value):
            worker.inspect_onnx(memoryview(blob(7, blob(5, value))))
        with self.assertRaisesRegex(worker.Invalid, "UNSUPPORTED_ONNX"):
            inspect(bytes([16, 1]) + blob(13, b""))
        with self.assertRaisesRegex(worker.Invalid, "NONFINITE"):
            inspect(bytes([16, 1]) + blob(9, struct.pack("<f", float("inf"))))
        with self.assertRaises(worker.Invalid):
            worker.inspect_onnx(memoryview(b"garbage"))

    def test_linear_json_schemas_and_finite_values(self):
        self.assertEqual(worker.evaluate(b'{"weight":[1,2,3,4]}', "json")["prediction"], 1)
        model = dict(kind="ridge-regression", task="regression", features=["x"], target="label", trainingRows=4,
                     seed=7, mean=[0.0], scale=[2.0], coefficients=[2.0], intercept=3.0)
        self.assertEqual(worker.evaluate(json.dumps(model).encode(), "json")["prediction"], 4.0)
        for data in (b'{"weight":[1,2,3,1e999]}', b'{"weight":[1,2,3,NaN]}', b'{"weight":[1,2,3,false]}',
                     b'{"weight":[1,2,3,4],"weight":[1,2,3,4]}', b'{"weight":[1,2,3]}'):
            with self.subTest(data=data), self.assertRaises(worker.Invalid):
                worker.evaluate(data, "json")

    def test_checks_spatial_cv_counts_fold_disjointness_and_numeric_metrics(self):
        model = dict(kind="constant", task="regression", features=["x"], target="label", trainingRows=2, seed=7, value=2.0)
        score = dict(count=1, mae=1.0, rmse=1.0, meanBias=-1.0)
        holdout = dict(model=score, baseline=score)
        folds = [dict(validationBlocks=[[i, 1]], validationIds=[f"row{i}"], validation=holdout) for i in (1, 2)]
        metrics = dict(seed=7, validation=holdout, test=holdout, crossValidation=folds)
        data = json.dumps(model).encode()
        self.assertEqual(worker.evaluate(data, "json", json.dumps(metrics).encode())["spatialMetrics"],
                         dict(folds=2, validationRows=1, testRows=1))
        del metrics["test"]
        self.assertEqual(worker.evaluate(data, "json", json.dumps(metrics).encode())["spatialMetrics"],
                         dict(folds=2, validationRows=1))
        folds[1]["validationIds"] = folds[0]["validationIds"]
        with self.assertRaises(worker.Invalid):
            worker.evaluate(data, "json", json.dumps(metrics).encode())

    def test_paired_classification_cv_uses_random_minus_spatial_f1(self):
        model = dict(kind="constant", task="classification", features=["x"], target="label", trainingRows=4,
                     seed=7, value=0)
        good = dict(count=2, labels=[0, 1], confusion=[[1, 0], [0, 1]], macroF1=1, recall=[1, 1])
        wrong = dict(count=2, labels=[0, 1], confusion=[[0, 1], [1, 0]], macroF1=0, recall=[0, 0])
        spatial = [dict(validationIds=[f"row{i}", f"row{i+1}"], validationBlocks=[[i, 0], [i+1, 0]],
                        validation=dict(model=wrong, baseline=wrong)) for i in (0, 2)]
        random = [dict(validationIds=[f"row{i}", f"row{i+2}"], validation=dict(model=good, baseline=wrong))
                  for i in (0, 1)]
        metrics = dict(seed=7, validation=dict(model=good, baseline=wrong), crossValidation=spatial,
                       randomCrossValidation=random, spatialLeakageDelta=1)
        self.assertEqual(worker.spatial_metrics(metrics, model),
                         dict(folds=2, validationRows=2, spatialLeakageDelta=1))
        self.assertEqual(worker.structured(json.dumps(model).encode(), json.dumps(metrics).encode())["spatialMetrics"],
                         dict(folds=2, validationRows=2))
        with self.assertRaises(worker.Invalid):
            worker.spatial_metrics(dict(metrics, spatialLeakageDelta=-1), model)
        del metrics["spatialLeakageDelta"]
        with self.assertRaises(worker.Invalid):
            worker.spatial_metrics(metrics, model)

    def test_cancellation_after_container_creation_waits_for_removal(self):
        with TemporaryDirectory() as temp, patch.object(gpu, "docker", side_effect=["id", "id", "removed"]) as docker, \
                patch.object(gpu, "static_container_output") as start:
            root = Path(temp)
            data = b'{"weight":[1,2,3,4]}'
            (root / "model.json").write_bytes(data)
            checks = iter([False, True])
            with self.assertRaisesRegex(gpu.Stop, "CANCELLED"):
                gpu.evaluate_static(root, dict(path="model.json", sha256=sha256(data).hexdigest()),
                                    cancelled=lambda: next(checks))
            start.assert_not_called()
            self.assertEqual(docker.call_args.args[:2], ("rm", "-fv"))

    def test_host_rejects_unsafe_formats_digests_and_paths_before_docker(self):
        with TemporaryDirectory() as temp, patch.object(gpu, "docker") as docker:
            root = Path(temp)
            model = root / "model.json"
            model.write_bytes(b'{"weight":[1,2,3,4]}')
            expected = sha256(model.read_bytes()).hexdigest()
            (root / "linked.json").symlink_to(model)
            (root / "folder").symlink_to(root)
            for path, expected_code in [
                ("bad.pkl", "UNSUPPORTED_ARTIFACT"), ("bad.pickle", "UNSUPPORTED_ARTIFACT"),
                ("bad.joblib", "UNSUPPORTED_ARTIFACT"), ("bad.pt", "UNSUPPORTED_ARTIFACT"),
                ("bad.pth", "UNSUPPORTED_ARTIFACT"), ("../model.json", "PATH_DENIED"),
                ("linked.json", "PATH_DENIED"), ("folder/model.json", "PATH_DENIED"), ("model.json", "INPUT_CHANGED"),
            ]:
                with self.subTest(path=path), self.assertRaisesRegex((gpu.Stop, gpu.Refusal), expected_code):
                    gpu.evaluate_static(root, dict(path=path, sha256=expected if path != "model.json" else "0"*64))
            (root / "metrics.json").touch()
            with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
                gpu.evaluate_static(root, dict(path="model.json", sha256=expected),
                                    dict(path="metrics.json", sha256="0"*64))
            docker.assert_not_called()


if __name__ == "__main__":
    unittest.main()
