"""Closed artifact parsing and pinned host admission."""
from hashlib import sha256
import json
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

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
        folds[1]["validationIds"] = folds[0]["validationIds"]
        with self.assertRaises(worker.Invalid):
            worker.evaluate(data, "json", json.dumps(metrics).encode())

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
