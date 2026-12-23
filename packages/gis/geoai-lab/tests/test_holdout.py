"""Exercise the data-only CPU protocol with a local interpreter and a stubbed container."""
from hashlib import sha256
import io
import json
import runpy
from math import sqrt
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import numpy as np
from shapely.geometry import Point, mapping

from gis_geoai_kit import tabular
from gis_geoai_kit.scaffold import encode_document
from gis_geoai_kit.split import spatial_block_split

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sandbox-runner" / "host"))
import gpu


def encoded(array):
    stream = io.BytesIO()
    np.save(stream, array, allow_pickle=False)
    return stream.getvalue()


class HoldoutTest(unittest.TestCase):
    def asset(self, name, content):
        data = content if isinstance(content, bytes) else json.dumps(content).encode()
        (self.root / name).write_bytes(data)
        return dict(path=name, sha256=sha256(data).hexdigest())

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        rows = [dict(id=str(i), block=[i, 0]) for i in range(6)]
        self.plan = dict(seed=4, train=rows[:4], val=rows[4:5], test=rows[5:])
        self.holdout = dict(split=self.asset("split.json", self.plan), features=self.asset("x.json", [[2]]),
                            labels=self.asset("y.npy", encoded(np.array([1.]))))
        self.split = self.holdout["split"]["sha256"]
        self.model = self.asset("model.json", dict(task="regression", target="level", features=["x"], seed=4,
                                                   trainingRows=4, kind="constant", value=2, splitSha256=self.split))
        self.request = dict(root=self.root, model=self.model, operation="scoreHoldout", task="tabular_spatial_ml",
                            objective="regression", unit="m", holdout=self.holdout)
        self.static = dict(format="json", modelSha256=self.model["sha256"], status="PASS", check="tabular_readback",
                           modelKind="constant", prediction=2)
        self.reply = dict(splitSha256=self.split, status="PASS", evaluationMode="holdout_scored", format="json", modelSha256=self.model["sha256"],
                          holdoutSha256={k: v["sha256"] for k, v in self.holdout.items()}, task="tabular_spatial_ml",
                          objective="regression", unit="m", sampleCount=2, metrics=dict(rmse=1, bias=1, ubrmse=0),
                          pearsonRStatus="zero_variance_prediction")
        self.docker = self.enterContext(patch.object(gpu, "docker", return_value=""))
        self.start = self.enterContext(patch.object(gpu, "static_container_output"))

    def local_reader(self, name, cancelled):
        args = self.docker.call_args.args
        self.assertEqual(args[:3], ("create", "--name", name))
        self.assertIn("--network=none", args)
        self.assertIn(gpu.EVAL_IMAGE, args)
        inputs, worker = [a.split("=", 1)[1].split(":")[0] for a in args if a.startswith("--volume=")]
        expected = {"model", "request.json", *self.holdout}
        if "manifestSha256" in json.loads((Path(inputs) / "request.json").read_bytes()):
            expected.add("manifest")
        self.assertEqual(set(p.name for p in Path(inputs).iterdir()), expected)
        self.assertNotIn(str(self.root), (Path(inputs) / "request.json").read_text())
        self.assertEqual(sha256(Path(worker).read_bytes()).hexdigest(), gpu.STATIC_EVAL_SHA)
        return subprocess.check_output([sys.executable, *args[-5:-3], worker, inputs, args[-1]], timeout=10)

    def test_static_never_satisfies_score_and_score_never_satisfies_static(self):
        self.start.return_value = json.dumps(self.static).encode()
        self.assertEqual(gpu.evaluate_static(self.root, self.model)["evaluationMode"], "static_only")
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.evaluate_static(**self.request)
        self.start.return_value = json.dumps(self.reply).encode()
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.evaluate_static(self.root, self.model)
        self.assertEqual(gpu.evaluate_static(**self.request), self.reply)

    def test_refuse_unbound_or_invalid_continuous_metrics(self):
        for patch_fields in [dict(holdoutSha256={}), dict(unit="cm"), dict(pearsonRStatus="ok"),
                             dict(sampleCount=0), dict(sampleCount=1), dict(pearsonRStatus="undefined"),
                             dict(metrics=dict(self.reply["metrics"], pearsonR=None)),
                             dict(metrics=dict(self.reply["metrics"], bias=float("inf")))]:
            self.start.return_value = json.dumps(dict(self.reply, **patch_fields)).encode()
            with self.subTest(fields=patch_fields), self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
                gpu.evaluate_static(**self.request)

    def test_no_graph_or_unsafe_input_never_starts(self):
        with self.assertRaisesRegex(gpu.Stop, "VISION_GRAPH_REQUIRED"):
            gpu.evaluate_static(self.root, dict(self.model, path="model.safetensors"), operation="scoreHoldout",
                                task="continuous_regression", unit="m", holdout={})
        for path, code in [("x.joblib", "UNSUPPORTED_ARTIFACT"), ("x.json", "INPUT_CHANGED"),
                           ("../x.json", "PATH_DENIED"), ("model.json", "UNSUPPORTED_ARTIFACT")]:
            self.holdout["features"] = dict(path=path, sha256="0" * 64)
            with self.subTest(path=path), self.assertRaisesRegex(gpu.Stop, code):
                gpu.evaluate_static(**self.request)
        self.docker.assert_not_called()

    def test_reader_refuses_executable_fields_and_nonpositive_scaler(self):
        self.start.side_effect = self.local_reader
        model = dict(task="regression", target="level", features=["x"], seed=4, trainingRows=4,
                     splitSha256=self.split, kind="ridge-regression", mean=[0], scale=[1], coefficients=[1], intercept=0)
        for change in [dict(loader="custom"), dict(scale=[0]), dict(coefficients=["bad"])]:
            request = dict(self.request, model=self.asset("model.json", dict(model, **change)))
            with self.subTest(change=change), self.assertRaisesRegex(gpu.Stop, "INVALID_ARTIFACT"):
                gpu.evaluate_static(**request)

    def score_rows(self, features, targets, model, **parameters):
        self.start.side_effect = self.local_reader
        self.plan["test"] = [dict(id=f"test{i}", block=[i + 10, 0]) for i in range(len(features))]
        self.holdout.update(split=self.asset("split.json", self.plan), features=self.asset("x.json", features),
                            labels=self.asset("y.json", targets) if type(targets[0]) is str else
                            self.asset("y.npy", encoded(np.asarray(targets))))
        digest = self.holdout["split"]["sha256"]
        if "metrics" in self.holdout:
            report = json.loads((self.root / "cv.json").read_bytes())
            report.setdefault("splitSha256", digest)
            self.holdout["metrics"] = self.asset("cv.json", report)
        model = self.asset("model.json", dict(target="level", features=["x"], seed=4, trainingRows=4,
                                              splitSha256=digest, **model))
        return gpu.evaluate_static(**dict(self.request, model=model, **parameters))

    def test_classification_scores_actual_rows_and_reports_confusion(self):
        model = dict(task="classification", kind="logistic-regression", mean=[2], scale=[2],
                     coefficients=[[1]], intercept=[0], classes=["dry", "wet"])
        result = self.score_rows([[0], [2], [4], [8]], ["dry", "wet", "wet", "wet"], model,
                                 objective="classification", unit="1")
        self.assertEqual(result["sampleCount"], 4)
        self.assertEqual(result["metrics"], dict(accuracy=0.75, macroF1=(2/3 + 4/5)/2))
        self.assertEqual(result["confusion"], dict(labels=["dry", "wet"], matrix=[[1, 0], [1, 2]]))

    def test_regression_scores_real_scaled_rows_and_binds_paired_cv(self):
        def fold(ids, rmse, blocks=None):
            score = dict(count=len(ids), mae=rmse, rmse=rmse, meanBias=0)
            result = dict(validationIds=ids, validation=dict(model=score, baseline=score))
            if blocks is not None:
                result["validationBlocks"] = blocks
            return result

        spatial = [fold(["0", "2"], 2, [[0, 0], [2, 0]]), fold(["1", "3"], 4, [[1, 0], [3, 0]])]
        random = [fold(["1", "2"], 1), fold(["0", "3"], 2)]
        report = dict(seed=4, validation=fold(["4"], 1)["validation"], crossValidation=spatial,
                      randomCrossValidation=random, spatialLeakageDelta=1.5)
        self.holdout["metrics"] = self.asset("cv.json", report)
        model = dict(task="regression", kind="ridge-regression", mean=[2], scale=[2], coefficients=[2], intercept=1)
        inputs = ([[2], [4], [6]], [0., 4., 2.], model)
        result = self.score_rows(*inputs)
        self.assertEqual((result["sampleCount"], result["unit"], result["pearsonRStatus"]), (3, "m", "ok"))
        for key, expected in dict(rmse=sqrt(11/3), bias=1, ubrmse=sqrt(8/3), pearsonR=0.5).items():
            self.assertAlmostEqual(result["metrics"][key], expected)
        self.assertEqual(result["spatialLeakageDelta"], 1.5)
        for patch_fields, code in [
            (dict(splitSha256="0" * 64), "SPLIT_MISMATCH"),
            (dict(spatialLeakageDelta=-1.5), "INVALID_ARTIFACT"),
            (dict(randomCrossValidation=[fold(["1", "2"], 1), fold(["0", "4"], 2)]), "INVALID_ARTIFACT"),
            (dict(randomCrossValidation=[fold(["0"], 1), fold(["1", "2", "3"], 2)]), "INVALID_ARTIFACT"),
            (dict(crossValidation=[dict(spatial[0], validationBlocks=[[0, 0], [10, 0]]), spatial[1]]), "INVALID_SPLIT"),
        ]:
            with self.subTest(patch=patch_fields), self.assertRaisesRegex(gpu.Stop, code):
                self.holdout["metrics"] = self.asset("cv.json", dict(report, **patch_fields))
                self.score_rows(*inputs)

    def test_regression_reports_undefined_pearson_without_numeric_placeholder(self):
        model = dict(task="regression", kind="ridge-regression", mean=[0], scale=[1], coefficients=[1], intercept=0)
        for samples, targets, status in [
            ([[2]], [1.], "insufficient_samples"),
            ([[2], [3]], [1., 1.], "zero_variance_target"),
            ([[2], [2]], [1., 2.], "zero_variance_prediction"),
        ]:
            with self.subTest(status=status):
                result = self.score_rows(samples, targets, model)
                self.assertEqual(result["pearsonRStatus"], status)
                self.assertEqual(result["metrics"].keys(), {"rmse", "bias", "ubrmse"})

    def test_multiclass_scoring_counts_classes_unseen_during_training(self):
        model = dict(task="classification", kind="logistic-regression", mean=[0], scale=[1],
                     coefficients=[[-1], [0], [1]], intercept=[0, 1, 0], classes=[0, 1, 2])
        result = self.score_rows([[-2], [0], [2], [3]], [0, 1, 2, 3], model,
                                 objective="classification", unit="1")
        self.assertEqual(result["metrics"], dict(accuracy=0.75, macroF1=(1 + 1 + 2/3)/4))
        self.assertEqual(result["confusion"], dict(labels=[0, 1, 2, 3],
                                                  matrix=[[1, 0, 0, 0], [0, 1, 0, 0],
                                                          [0, 0, 1, 0], [0, 0, 1, 0]]))

    def swapped_plans(self):
        samples = [dict(id=str(i), image_id="table", geometry=mapping(Point(300*i + 20, 30)),
                        properties=dict(x=i, level=2)) for i in range(12)]
        plans = [spatial_block_split(samples, crs=3857, block_size=size, buffer=10, seed=42)
                 for size in (100, 150)]
        original, replacement = plans
        self.assertEqual(len(original["train"]), len(replacement["train"]))
        self.assertTrue({row["id"] for row in original["train"]} & {row["id"] for row in replacement["test"]})
        self.holdout["split"] = self.asset("split.json", encode_document(replacement))
        self.start.side_effect = self.local_reader
        return samples, original, replacement

    def test_tabular_rejects_100m_to_150m_split_swap_and_missing_binding(self):
        samples, original, replacement = self.swapped_plans()
        (self.root / "assets").mkdir()
        self.asset("assets/train.json", dict(crs="EPSG:3857", samples=samples))
        with patch.object(tabular, "roots", return_value=(self.root, self.root)):
            tabular.run(dict(task="regression", estimator="baseline", features=["x"], target="level",
                             inputPath="assets/train.json", blockSize=100, buffer=10, seed=42, folds=0))
        model = json.loads((self.root / "checkpoints-tabular-model.json").read_bytes())
        self.assertEqual(model["splitSha256"], sha256(encode_document(original)).hexdigest())
        self.holdout.update(features=self.asset("x.json", [[int(row["id"])] for row in replacement["test"]]),
                            labels=self.asset("y.json", [2] * len(replacement["test"])))
        for bound in (True, False):
            if not bound:
                del model["splitSha256"]
            self.request["model"] = self.asset("model.json", model)
            with self.subTest(bound=bound), self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
                gpu.evaluate_static(**self.request)

    def vision_request(self, digest, ids):
        del self.holdout["features"]
        grid = np.ones((len(ids), 1, 1))
        self.holdout.update(rasters=self.asset("rasters.npy", encoded(grid[:, None])),
                            mask=self.asset("mask.npy", encoded(grid.astype(bool))),
                            labels=self.asset("labels.npy", encoded(grid)),
                            windows=self.asset("windows.json", [dict(id=key, row=0, col=0) for key in ids]))
        model = self.asset("model.onnx", b"garbage")
        manifest = dict(splitSha256=digest, files=[model],
                        driver=dict(task="continuous_regression", exportFormat="onnx", splitSha256=digest))
        return dict(root=self.root, model=model, operation="scoreHoldout", task="continuous_regression",
                    unit="m", holdout=self.holdout, manifest=self.asset("manifest.json", manifest))

    def test_yolo_cpu_boxes_stitch_across_asymmetric_padded_tiles(self):
        from PIL import Image
        from gis_geoai_kit.projection import Affine
        from gis_geoai_kit.stitch import stitch

        script = Path(__file__).resolve().parents[4] / "docker/gis-oci-gpu/evaluate_yolo.py"
        with patch.dict(sys.modules, onnxruntime=Mock()):
            detect = runpy.run_path(str(script))["detect"]
        rows = []
        for i in range(2):
            name = f"tile-{i}.png"
            Image.new("RGB", (128, 128), (255, 0, 0)).save(self.root / name)
            rows.append(dict(file=name, col=11+i*118, row=23, width=118, height=114, padding_trbl=[5, 7, 9, 3]))

        def infer(outputs, inputs):
            self.assertEqual(outputs, ["boxes"])
            self.assertEqual(list(inputs), ["images"])
            self.assertEqual(inputs["images"].shape, (1, 3, 128, 128))
            np.testing.assert_array_equal(inputs["images"][0, :, 0, 0], [1, 0, 0])
            boxes = np.zeros((1, 5, 336), dtype=np.float32)
            boxes[0, :, 0] = [next(centers), 25, 16, 12, .9]
            return [boxes]

        centers = iter([121, 3])
        grid = Affine(500120.75, 1.7, .65, 3456000.25, .48, -1.25)
        with patch.dict(detect.__globals__, Path=lambda path: self.root if path == "/test" else self.fail(path)):
            prediction, = stitch(detect(Mock(run=infer), grid, rows, 128, .1))
        self.assertEqual(prediction.geometry.bounds, (121, 37, 137, 49))
        self.assertIsNone(prediction.tile)

    def test_vision_rejects_100m_to_150m_split_swap_before_graph_inference(self):
        _, original, replacement = self.swapped_plans()
        request = self.vision_request(sha256(encode_document(original)).hexdigest(),
                                      [row["id"] for row in replacement["test"]])
        with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
            gpu.evaluate_static(**request)
        del request["manifest"]
        with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
            gpu.evaluate_static(**request)

    def test_onnx_holdout_refuses_a_malformed_embedded_graph(self):
        self.start.side_effect = self.local_reader
        request = self.vision_request(self.split, ["5"])
        with self.assertRaisesRegex(gpu.Stop, "INVALID_ARTIFACT"):
            gpu.evaluate_static(**request)
        request["model"] = self.asset("other.onnx", b"changed")
        with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
            gpu.evaluate_static(**request)

    def test_numeric_inputs_cannot_fall_back_to_a_static_report(self):
        self.start.side_effect = self.local_reader
        # Simulate the pinned reader without a scoring implementation.
        no_scorer = """
if hasattr(worker, "score_holdout"):
    del worker.score_holdout
"""
        entry = gpu.HOLDOUT_ENTRY.replace("import static_eval as worker", "import static_eval as worker" + no_scorer)
        with patch.object(gpu, "HOLDOUT_ENTRY", entry), self.assertRaisesRegex(gpu.Stop, "HOLDOUT_UNAVAILABLE"):
            gpu.evaluate_static(**self.request)

    def test_reader_rejects_non_numeric_data_before_scoring(self):
        self.start.side_effect = self.local_reader
        header = io.BytesIO()
        np.lib.format.write_array_header_1_0(header, dict(descr="|O", fortran_order=False, shape=(1,)))
        for name, body, code in [
            ("y.npy", header.getvalue(), "UNSUPPORTED_DTYPE"),
            ("y.npy", b"\x80\x04N.", "UNSUPPORTED_DTYPE"),
            ("y.npy", encoded(np.array(["1"])), "UNSUPPORTED_DTYPE"),
            ("y.npy", encoded(np.array([np.inf])), "NONFINITE"),
            ("y.json", [True], "INVALID_ARTIFACT"),
            ("y.json", ["invalid"], "INVALID_ARTIFACT"),
            ("y.json", [1, 2], "INVALID_ARTIFACT"),
        ]:
            self.holdout["labels"] = self.asset(name, body)
            with self.subTest(code=code), self.assertRaisesRegex(gpu.Stop, code):
                gpu.evaluate_static(**self.request)

    def test_reader_rejects_invalid_feature_arrays(self):
        self.start.side_effect = self.local_reader
        header = io.BytesIO()
        np.lib.format.write_array_header_1_0(header, dict(descr="|O", fortran_order=False, shape=(1, 1)))
        for data, code in [
            (header.getvalue(), "UNSUPPORTED_DTYPE"), (b"\x80\x04N.", "UNSUPPORTED_DTYPE"),
            (encoded(np.array([[np.inf]])), "NONFINITE"), (encoded(np.array([[np.nan]])), "NONFINITE"),
            (encoded(np.ones((2, 1))), "INVALID_ARTIFACT"), (encoded(np.ones((1, 2))), "INVALID_ARTIFACT"),
            (encoded(np.ones((1,))), "INVALID_ARTIFACT"),
        ]:
            self.holdout["features"] = self.asset("x.npy", data)
            with self.subTest(data=data[:32]), self.assertRaisesRegex(gpu.Stop, code):
                gpu.evaluate_static(**self.request)

    def test_reader_rejects_shared_blocks_and_duplicate_ids(self):
        self.start.side_effect = self.local_reader
        for row in [dict(id="5", block=[1, 0]), dict(id="1", block=[5, 0])]:
            self.holdout["split"] = self.asset("split.json", dict(self.plan, test=[row]))
            with self.subTest(row=row), self.assertRaisesRegex(gpu.Stop, "INVALID_SPLIT"):
                gpu.evaluate_static(**self.request)

    def test_unique_pixels_and_correlation_are_independent_of_tabular_counts(self):
        request = dict(format="onnx", operation="scoreHoldout", modelSha256="a" * 64, unit="K",
                       task="continuous_regression", holdoutSha256={"mask": "b" * 64, "split": self.split},
                       manifestSha256="c" * 64)
        result = dict(request, splitSha256=self.split, evaluationMode="holdout_scored", status="PASS", uniqueValidPixels=7,
                      pearsonRStatus="ok", metrics=dict(rmse=0, bias=0, ubrmse=0, pearsonR=1, mae=0, r2=1),
                      provider=["CPUExecutionProvider"])
        del result["operation"]
        self.assertEqual(gpu.check_holdout(result, request), result)
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.check_holdout(dict(result, sampleCount=7), request)

    def test_discrete_vision_binds_task_digests_and_metric_family(self):
        request = dict(format="onnx", operation="scoreHoldout", modelSha256="a" * 64, unit="1",
                       task="change_detection", holdoutSha256={"mask": "b" * 64, "split": self.split},
                       manifestSha256="c" * 64)
        result = dict(request, splitSha256=self.split, evaluationMode="holdout_scored", status="PASS", uniqueValidPixels=7,
                      metrics=dict(miou=0.4, f1=0.52))
        del result["operation"]
        self.assertEqual(gpu.check_holdout(result, request), result)
        for patch_fields in [dict(holdoutSha256={}), dict(task="semantic_segmentation"),
                             dict(uniqueValidPixels=0), dict(metrics=dict(miou=0.4, f1=None)),
                             dict(pearsonRStatus="zero_variance_target"), dict(metrics=dict(miou=1.1, f1=0.52))]:
            with self.subTest(fields=patch_fields), self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
                gpu.check_holdout(dict(result, **patch_fields), request)
