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


class VisionAdmission(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = base / str(uuid.uuid4())
        self.root.mkdir(mode=0o700)
        self.identity = "GPU-" + str(uuid.uuid4())
        self.enterContext(patch.dict(gpu.os.environ, CUDA_VISIBLE_DEVICES=self.identity, GIS_GPU_BASELINE_MIB="10"))
        self.enterContext(patch.object(gpu, "STATE", base / "state"))
        self.inputs = base / "inputs"
        self.inputs.mkdir()
        (self.root / "eval").mkdir()
        (self.root / "assets").mkdir()
        self.scenes = []
        assets = {}
        for split in ("train", "val"):
            name = f"assets/{split}.npy"
            data = split.encode()
            (self.root / name).write_bytes(data)
            assets[name] = sha256(data).hexdigest()
            self.scenes.append(dict(split=split, rasters=[name], mask=None))
        self.cfg = dict(id="yolo11", task="object_detection", framework="ultralytics", backbone="yolo11n",
                        uuid=self.identity, precision="fp16", backend="cuda", tileManifest="eval/vision-fit.json",
                        tileSize=128, batchSize=1, gradientAccumulation=1, seed=1, epochs=1, maxSteps=1,
                        vramBudgetMiB=100, exportFormat="safetensors", assetSha256=assets)
        self.freeze()
        self.job = dict(status=gpu.POLICY, image=gpu.GPU_IMAGE, trainerSha256=gpu.VISION_SHA,
                        directory=str(self.root), mode="vision", driver=self.cfg, allocatorFraction=.5,
                        nvmlLimitBytes=100 * gpu.MIB, nvmlPollMs=25, cgroupRamBytes=512 * gpu.MIB, timeoutMs=10000)

    def freeze(self):
        data = json.dumps(dict(task="object_detection", tileSize=128, scenes=self.scenes)).encode()
        (self.root / "eval/vision-fit.json").write_bytes(data)
        self.cfg["manifestSha256"] = sha256(data).hexdigest()

    def test_only_pinned_driver_and_frozen_fit_inputs(self):
        (self.root / "custom.py").touch()
        (self.root / "test").mkdir()
        mounts, cmd = gpu.prepare(self.job, self.root, self.inputs)
        self.assertEqual(mounts, ["--entrypoint=/opt/python/bin/python3.12", f"--volume={self.inputs}:/fit:ro,Z"])
        self.assertEqual(cmd, ["-IB", "/fit/driver.py"])
        self.assertIn(gpu.VISION_SHA, (runner.parent / "geoai-lab/src/trainer.ts").read_text())
        self.assertEqual(sha256((self.inputs / "driver.py").read_bytes()).hexdigest(), gpu.VISION_SHA)
        self.assertEqual({p.name for p in self.inputs.iterdir()}, {"assets", "fit.json", "driver.py", "params.json"})

    def test_unknown_scripts_unsafe_options_and_uuid_substitution_never_start(self):
        for override in [dict(script="pass"), dict(isolationTier="hw_mig"), dict(mode="python"),
                         dict(trainerSha256=gpu.YOLO_SHA)]:
            with self.assertRaisesRegex(gpu.Stop, "BLOCKED_NO_HW_VRAM_ISOLATION"):
                gpu.supervise(self.job | override, self.fail, self.fail, self.fail)
        for override in [dict(id="python"), dict(precision="auto"), dict(uuid="GPU-" + str(uuid.uuid4())),
                         dict(batchSize=True), dict(gradientAccumulation=-1), dict(maxSteps=0), dict(seed=1.2),
                         dict(script="pass"), dict(tileManifest="../fit.json"), dict(vramBudgetMiB=101),
                         dict(backbone="x.py"), dict(exportFormat="pt"), dict(tileSize=42), dict(epochs=501)]:
            with self.assertRaisesRegex(gpu.Stop, "CONFIG"):
                gpu.supervise(self.job | dict(driver=self.cfg | override), self.fail, self.fail, self.fail)
        self.assertFalse(gpu.STATE.exists())

    def test_modified_input_test_scene_and_traversal_are_rejected(self):
        (self.root / "assets/train.npy").write_text("different")
        with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
            gpu.prepare(self.job, self.root, self.inputs)
        self.scenes[0]["split"] = "test"
        self.freeze()
        with self.assertRaisesRegex(gpu.Stop, "INVALID_INPUT"):
            gpu.prepare(self.job, self.root, self.inputs)
        self.scenes[0].update(split="train", rasters=["assets/../train.npy"])
        self.cfg["assetSha256"]["assets/../train.npy"] = self.cfg["assetSha256"].pop("assets/train.npy")
        self.freeze()
        with self.assertRaisesRegex(gpu.Stop, "PATH_DENIED"):
            gpu.prepare(self.job, self.root, self.inputs)

    def test_missing_wheel_returns_runtime_evidence_before_training(self):
        import runpy
        import importlib.metadata as metadata
        driver = runner / "host/vision_driver.py"
        config = json.dumps(self.cfg)
        with (patch.object(sys, "argv", [str(driver), gpu.VISION_SHA, ".1"]),
              patch.object(Path, "read_bytes", autospec=True, side_effect=[driver.read_bytes(), config.encode()]),
              patch.object(metadata, "version", side_effect=metadata.PackageNotFoundError),
              patch.object(Path, "write_text") as write, patch.object(Path, "replace"),
              self.assertRaises(SystemExit)):
            runpy.run_path(str(driver), run_name="__main__")
        evidence = json.loads(write.call_args.args[0])
        self.assertEqual(evidence["code"], "BACKEND_UNAVAILABLE")
        self.assertIn("torch", evidence["missing"])
        self.assertIn("ultralytics", evidence["missing"])
        self.assertIsNone(evidence["runtime"]["safetensors"])

    def simulate(self, failure, residual=None):
        from unittest.mock import Mock
        from types import SimpleNamespace
        baseline = dict(uuid=self.identity, used=10 * gpu.MIB, free=400 * gpu.MIB, total=512 * gpu.MIB, pids=[])
        active = baseline | dict(used=(110 if failure == "VRAM" else 50) * gpu.MIB, pids=[9])
        if failure == "MONITOR_LOST":
            active = gpu.Stop("MONITOR_LOST")
        after = baseline | (residual or {})
        probe = Mock(side_effect=[baseline, active, after])
        device = SimpleNamespace(uuid=self.identity, minor=2, sample=probe)
        wait = Mock(returncode=0)
        wait.poll.return_value = None if failure in ("VRAM", "CANCELLED", "MONITOR_LOST") else 0
        wait.stdout.read.return_value = "1"
        events = []

        def docker(op, *args):
            if op == "inspect":
                return json.dumps(dict(Memory=512*gpu.MIB, MemorySwap=512*gpu.MIB, PidsLimit=64,
                                       Running=False, Pid=0, ExitCode=1, OOMKilled=failure == "OOM"))
            if op == "rm":
                self.assertEqual(probe.call_count, 2)
        with (patch.object(gpu, "docker", side_effect=docker), patch.object(gpu.subprocess, "Popen", return_value=wait),
              patch.object(gpu.subprocess, "run") as kill,
              self.assertRaisesRegex(gpu.Stop, "CONTEXT_REMAINS" if residual else failure)):
            gpu.supervise(self.job, events.append, lambda: failure == "CANCELLED", lambda _: device)
        self.assertEqual(probe.call_count, 3)
        self.assertEqual(kill.called, failure in ("VRAM", "CANCELLED", "MONITOR_LOST"))
        self.assertFalse((self.root / "published").exists())
        retained = bool(residual) or failure == "MONITOR_LOST"
        self.assertEqual((gpu.STATE / self.identity / "quarantine").exists(), retained)
        if retained:
            self.assertNotIn("settled", [event["event"] for event in events])
        else:
            self.assertEqual(events[-1]["after"], baseline)
            self.assertEqual(events[-1]["failure"], failure)

    def test_oom_abort_budget_and_process_failure_reconcile_after_removal(self):
        for reason in ("OOM", "CANCELLED", "VRAM", "PROCESS_FAILED"):
            with self.subTest(reason=reason):
                self.simulate(reason)

    def test_lingering_pid_blocks_release_after_abort(self):
        self.simulate("CANCELLED", dict(pids=[9]))

    def test_dirty_memory_blocks_release_after_oom(self):
        self.simulate("OOM", dict(used=26 * gpu.MIB + 1))

    def test_monitor_loss_retains_marker_even_when_exit_is_clean(self):
        self.simulate("MONITOR_LOST")

    def test_vision_publication_requires_task_specific_finite_telemetry(self):
        self.cfg["exportFormat"] = "json"
        reports = {
            "object_detection": dict(mAP50=.2, mAP50_95=.1, recall=.2, batch_size=1, box_loss=.4, cls_loss=.3, dfl_loss=.2),
            "semantic_segmentation": dict(miou=.5, dice=.4, foreground_fraction=.1, batch_size=1, tile_size=128),
            "change_detection": dict(f1=.5, iou=.3, false_alarm_rate=.1, no_change_fraction=.8),
        }
        for task, metrics in reports.items():
            with self.subTest(task=task), tempfile.TemporaryDirectory() as dest:
                out = Path(dest)
                self.cfg["task"] = task
                entry = dict(epoch=1, loss=.3, mAP=.1, **metrics)
                record = dict(driver=self.cfg["id"], uuid=self.identity, steps=1, testVisible=False)

                def write():
                    data = json.dumps(entry).encode()
                    (out / "metrics.jsonl").write_bytes(data)
                    record["sha256"] = {"metrics.jsonl": sha256(data).hexdigest()}
                    (out / "result.json").write_text(json.dumps(record))

                write()
                gpu.verify_output(out, self.job)
                (out / "receipt.json").unlink()
                (out / "manifest.json").unlink()
                entry[next(iter(metrics))] = float("inf")
                write()
                with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
                    gpu.verify_output(out, self.job)
                self.assertFalse((out / "receipt.json").exists())

    def test_unexpected_file_or_changed_metrics_prevent_publication(self):
        out = self.inputs
        metrics = out / "metrics.jsonl"
        metrics.write_text('{"epoch":1,"loss":0.2,"mAP":0.1}\n')
        self.cfg["exportFormat"] = "json"
        result = dict(driver=self.cfg["id"], uuid=self.identity, steps=1, testVisible=False,
                      sha256={"metrics.jsonl": sha256(metrics.read_bytes()).hexdigest()})
        (out / "result.json").write_text(json.dumps(result))
        unsafe = out / "model.pkl"
        unsafe.touch()
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.verify_output(out, self.job)
        unsafe.unlink()
        metrics.write_text('{"epoch":1,"loss":0.1,"mAP":0.1}\n')
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.verify_output(out, self.job)
        self.assertFalse((out / "receipt.json").exists())
