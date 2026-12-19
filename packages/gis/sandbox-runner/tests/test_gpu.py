"""Detection admission and immutable worker checks without device access."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

runner = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(runner / "host"))
import gpu


def digest(path):
    parts = (f"{file.name}\0{sha256(file.read_bytes()).hexdigest()}\n" for file in sorted(path.iterdir()))
    return sha256("".join(parts).encode()).hexdigest()


class Detection(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.root = self.base / str(uuid.uuid4())
        self.root.mkdir(mode=0o700)
        for split in ("train", "val", "test"):
            folder = self.root / split
            folder.mkdir()
            (folder / "image.png").write_text(split)
            if split != "test":
                (folder / "image.txt").touch()
            else:
                (folder / "scene.json").write_text("{}")
                (folder / "truth.json").write_text("[]")
        self.params = dict(epochs=1, size=128, trainSha256=digest(self.root / "train"),
                           valSha256=digest(self.root / "val"), confidence=.1, pretrained=False)
        self.job = dict(status=gpu.POLICY, image=gpu.GPU_IMAGE, trainerSha256=gpu.YOLO_SHA,
                        directory=str(self.root), mode="yolo_detect", detection=self.params,
                        allocatorFraction=.75, nvmlLimitBytes=7680 * gpu.MIB,
                        nvmlPollMs=20, cgroupRamBytes=4 * 1024**3, timeoutMs=60000)
        self.state = self.base / "state"
        self.state.mkdir(mode=0o700)
        self.enterContext(patch.object(gpu, "STATE", self.state))
        self.docker = self.enterContext(patch.object(gpu, "docker", side_effect=AssertionError))

    def deny(self, code, **changes):
        with self.assertRaisesRegex(gpu.Stop, code):
            gpu.supervise(self.job | changes, self.fail, self.fail, self.fail)
        self.assertFalse((self.state / "quarantine").exists())
        self.assertFalse(list(self.root.glob(".gpu-*")))
        self.docker.assert_not_called()

    def test_supervisor_entry_requires_broker_device_and_baseline(self):
        with patch.dict(gpu.os.environ, {}, clear=True), patch.object(sys, "argv", ["gpu.py"]):
            with self.assertRaisesRegex(gpu.Stop, "GPU_LEASE_REQUIRED"):
                gpu.main()

    def test_pins(self):
        host = (runner.parent / "geoai-lab/src/trainer.ts").read_text()
        for name, expected in [("approved", gpu.LINEAR_SHA), ("yolo_detect", gpu.YOLO_SHA),
                               ("evaluate_yolo", gpu.EVAL_SHA)]:
            file = runner.parents[2] / "docker/gis-oci-gpu" / (name + ".py")
            self.assertEqual(sha256(file.read_bytes()).hexdigest(), expected)
            self.assertIn(expected, host)
        self.assertIn(gpu.GPU_IMAGE, host)
        self.assertIn(gpu.EVAL_IMAGE, host)

    def test_reject_code_and_swapped_workers(self):
        for change in [dict(script="pass"), dict(mode="evaluate_yolo"), dict(image="sha256:" + "a"*64),
                       dict(trainerSha256=gpu.LINEAR_SHA), dict(status="free")]:
            self.deny("BLOCKED_NO_HW_VRAM_ISOLATION", **change)
        for change in [dict(script="pass"), dict(epochs=501), dict(size=1280), dict(confidence=float("nan"))]:
            self.deny("CONFIG", detection=self.params | change)

    def test_only_train_and_val(self):
        dest = self.base / "inputs"
        dest.mkdir()
        mounts, command = gpu.prepare(self.job, self.root, dest)
        self.assertEqual(command, ["-IB", "/opt/yolo_detect.py"])
        self.assertEqual({f.name for f in dest.iterdir()}, {"train", "val"})
        self.assertEqual(mounts[1:], [f"--volume={dest}/{s}:/{s}:ro,Z" for s in ("train", "val")])
        self.deny("INPUT_CHANGED", detection=self.params | dict(valSha256="0"*64))
        (self.root / "train/extra.py").touch()
        self.deny("PATH_DENIED")

    def test_linked_inputs(self):
        file = self.root / "train/image.png"
        file.unlink()
        file.symlink_to(self.root / "test/image.png")
        self.deny("PATH_DENIED")

    def test_backbone_requires_independent_approval_and_byte_verification(self):
        cache = self.base / "pretrained"
        cache.mkdir()
        data = b"fixture"
        record = dict(sha256=sha256(data).hexdigest(), license="test", url="https://example.invalid/fixture")
        self.params["pretrained"] = record["sha256"]
        (cache / "source.json").write_text(json.dumps(record))
        weight = cache / "yolo11n.safetensors"
        weight.write_bytes(data)
        self.deny("UNAPPROVED_WEIGHTS")
        (self.state / "backbones.json").write_text(json.dumps([record]))
        duplicate = cache / "other.json"
        duplicate.write_text(json.dumps(record))
        self.deny("UNAPPROVED_WEIGHTS")
        duplicate.unlink()
        dest = self.base / "inputs"
        dest.mkdir()
        mounts, _ = gpu.prepare(self.job, self.root, dest)
        self.assertEqual((dest / "pretrained.safetensors").read_bytes(), data)
        self.assertTrue(mounts[-1].endswith(":/pretrained.safetensors:ro,Z"))
        weight.write_bytes(b"tampered")
        self.deny("INPUT_CHANGED")

    def test_evaluator_mounts_and_pins(self):
        model = self.root / "best.onnx"
        model.write_bytes(b"locked")
        expected = sha256(model.read_bytes()).hexdigest()
        test = self.root / "test"
        with patch.object(gpu.subprocess, "check_output", return_value=json.dumps(
                dict(status="BLOCKED", modelSha256=expected))) as run:
            for m, t in [("0"*64, digest(test)), (expected, "0"*64)]:
                with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
                    gpu.evaluate_yolo(model, m, test, t, .1)
            run.assert_not_called()
            with patch.object(gpu, "docker"):
                gpu.evaluate_yolo(model, expected, test, digest(test), .1)
            args = run.call_args.args[0]
            self.assertEqual([a.split(":")[-2:] for a in args if a.startswith("--volume=")],
                             [["/test", "ro,Z"], ["/best.onnx", "ro,Z"]])
            self.assertIn("--read-only", args)
            self.assertIn("--network=none", args)
            self.assertFalse(any(a.startswith("--device") for a in args))
            self.assertEqual(args[-4:], [gpu.EVAL_IMAGE, gpu.EVAL_SHA, expected, "0.1"])


class ImageVerification(unittest.TestCase):
    def test_device_selection_and_vram_units(self):
        import os
        from types import SimpleNamespace
        from unittest.mock import Mock
        image = runner.parents[2] / "docker/gis-oci-gpu"
        with patch.object(sys, "path", [str(image), *sys.path]):
            import verify
        identity = "GPU-" + str(uuid.uuid4())
        baseline = dict(uuid=identity, pids=[], total=8192 * gpu.MIB, used=100 * gpu.MIB)
        device = SimpleNamespace(uuid=identity, minor=3, sample=Mock(return_value=baseline))
        abi = dict(gpuUuid=identity[4:], gpu="NVIDIA Test Device", gpuVramBytes=baseline["total"],
                   cudaAvailable=True, cuda="12.8", offline=True, yolo=dict(task="detect", parameters=1))
        self.assertFalse(verify.matches_device(abi | dict(gpuUuid="wrong"), baseline))
        self.assertFalse(verify.matches_device(abi | dict(gpuVramBytes=0), baseline))
        records, extras = verify.read_lock()
        for name in ("torch", "torchvision", "safetensors", "onnxruntime"):
            abi[name] = next(pin.split("-")[1] for pin in records if pin.startswith(name + "-"))
        for name in ("ultralytics", "ultralytics_thop"):
            abi[name] = next(pin.split("-")[1] for pin in extras if pin.startswith(name + "-"))
        abi["trainerSha256"] = sha256((image / "approved.py").read_bytes()).hexdigest()
        abi["yoloSha256"] = sha256((image / "yolo_detect.py").read_bytes()).hexdigest()
        evaluator = dict(onnxruntime=abi["onnxruntime"], trainers=[], trainingModules=[],
                         evaluatorSha256=sha256((image / "evaluate_yolo.py").read_bytes()).hexdigest())
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "gpu_image_build.json"
            path.write_text(json.dumps(dict(id="gpu", staging=dict(abi, extraWheels=extras, wheelRecordSha256=records))))
            path.with_name("gis-oci-eval.json").write_text(json.dumps(dict(id="eval", staging=evaluator)))
            with (patch.object(sys, "argv", ["verify.py", root]), patch.object(gpu, "STATE", Path(root)),
                  patch.object(gpu, "device_uuid", return_value=identity),
                  patch.object(gpu, "reserve", return_value=os.open(root, os.O_RDONLY)),
                  patch.object(gpu, "Nvidia", return_value=device),
                  patch.object(gpu, "docker", side_effect=["eval", "gpu", "version"]),
                  patch.object(verify.subprocess, "check_output", side_effect=[json.dumps(evaluator), json.dumps(abi), "driver"]),
                  patch.object(gpu, "settled", wraps=gpu.settled) as settle, patch("builtins.print")):
                verify.main()
                settle.assert_called_once_with(device, 100)
            result = json.loads(path.read_text())
            self.assertEqual(result["status"], "PASS")
            self.assertIn("--device=/dev/nvidia3", result["probe"])
            self.assertIn("--env=CUDA_VISIBLE_DEVICES=" + identity, result["probe"])
