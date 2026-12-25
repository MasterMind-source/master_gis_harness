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

    def test_metrics_capacity_admission(self):
        self.assertEqual(gpu.metrics_bytes(self.job), 4 * gpu.MIB)
        for limit in (1, 4, 64):
            self.assertEqual(gpu.metrics_bytes(dict(metricsMiB=limit)), limit * gpu.MIB)
            self.deny("INPUT_CHANGED", metricsMiB=limit, detection=self.params | dict(valSha256="0"*64))
        for invalid in (0, -1, 65, 1.5, True, "4", None):
            self.deny("CONFIG", metricsMiB=invalid)

    def test_only_metrics_get_the_larger_allowance(self):
        out = self.base / "output"
        out.mkdir()
        (out / "model.safetensors").touch()
        result = out / "result.json"
        result.touch()
        metrics = out / "metrics.jsonl"
        for policy, limit in [({}, 4), ({"metricsMiB": 1}, 1), ({"metricsMiB": 64}, 64)]:
            job = dict(mode="train", **policy)
            with metrics.open("wb") as stream:
                stream.truncate(limit * gpu.MIB)
            gpu.verify_output(out, job)
            with metrics.open("ab") as stream:
                stream.write(b"x")
            with self.assertRaisesRegex(gpu.Stop, "PATH_DENIED"):
                gpu.verify_output(out, job)
        metrics.write_text("{}")
        with result.open("wb") as stream:
            stream.truncate(gpu.MIB + 1)
        with self.assertRaisesRegex(gpu.Stop, "PATH_DENIED"):
            gpu.verify_output(out, job)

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

    def test_yolo_holdout_binds_training_and_scene_before_cpu_inference(self):
        def ref(name, data):
            raw = json.dumps(data).encode()
            (self.root / name).write_bytes(raw)
            return dict(path=name, sha256=sha256(raw).hexdigest())

        rows = [dict(id=str(i), block=[i, 0]) for i in range(4)]
        split = ref("split.json", dict(train=rows[:2], val=rows[2:3], test=rows[3:]))
        test = self.root / "test"
        scene = dict(id="3", tiles=[dict(file="image.png", padding=[3, 5, 7, 9])])
        ref("test/scene.json", scene)
        model = ref("model.onnx", "fixture")
        driver = dict(id="yolo11", task="object_detection", exportFormat="onnx", splitSha256=split["sha256"])
        manifest = dict(driver=driver, files=[model], splitSha256=split["sha256"])
        holdout = dict(split=split, test=dict(path="test", sha256=digest(test)))
        request = dict(operation="scoreHoldout", root=self.root, task=driver["task"], unit="1", confidence=.1,
                       model=model, holdout=holdout, manifest=ref("manifest.json", manifest), ram=512 * gpu.MIB)
        for changed in (dict(manifest, splitSha256="0"*64), dict(manifest, driver=dict(driver, splitSha256="0"*64))):
            with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
                gpu.evaluate_static(**dict(request, manifest=ref("swapped.json", changed)))
        ref("test/scene.json", dict(scene, id="0"))
        with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
            gpu.evaluate_static(**request)
        with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
            gpu.evaluate_static(**dict(request, holdout=dict(holdout, test=dict(path="test", sha256=digest(test)))))
        ref("test/scene.json", scene)
        self.docker.assert_not_called()

        with patch.object(gpu, "docker") as docker, self.assertRaisesRegex(gpu.Stop, "CANCELLED"):
            gpu.evaluate_static(**request, cancelled=lambda: docker.called)
        self.assertEqual(docker.call_args.args[:2], ("rm", "-fv"))

        def readback(name, cancelled, timeout):
            args = docker.call_args.args
            self.assertIn(f"--memory={request['ram']}", args)
            self.assertEqual(args[-4:], (gpu.EVAL_IMAGE, gpu.EVAL_SHA, model["sha256"], "0.1"))
            tiles, graph = [Path(a.split("=", 1)[1].split(":")[0]) for a in args if a.startswith("--volume=")]
            self.assertEqual(graph.name, "best.onnx")
            self.assertEqual(graph.read_bytes(), (self.root / "model.onnx").read_bytes())
            self.assertEqual(json.loads((tiles / "scene.json").read_bytes())["tiles"],
                             [dict(file="image.png", padding_trbl=[5, 7, 9, 3])])
            return json.dumps({"mAP@0.50": 0, "mAP@0.50:0.95": 0, "center_px": {"P95": None},
                               "provider": ["CPUExecutionProvider"], "modelSha256": model["sha256"],
                               "status": "BLOCKED", "matched": 0, "missed": 1, "detections": []})

        with patch.object(gpu, "docker") as docker, patch.object(gpu, "static_container_output", side_effect=readback):
            score = gpu.evaluate_static(**request)
        self.assertEqual(score["status"], "BLOCKED")
        self.assertEqual(score["splitSha256"], split["sha256"])
        self.assertEqual(score["holdoutSha256"]["test"], digest(test))
        self.assertEqual(score["metrics"], dict(mAP50=0, mAP50_95=0, centerP95Px=None))
        self.assertNotIn("detections", score)


class ImageVerification(unittest.TestCase):
    def test_device_selection_and_vram_units(self):
        import os
        from types import SimpleNamespace
        from unittest.mock import Mock
        image = runner.parents[2] / "docker/gis-oci-gpu"
        with patch.object(sys, "path", [str(image), *sys.path]):
            import verify
            from wheel_lock import read_lock
        identity = "GPU-" + str(uuid.uuid4())
        baseline = dict(uuid=identity, pids=[], total=8192 * gpu.MIB, used=100 * gpu.MIB)
        device = SimpleNamespace(uuid=identity, minor=3, sample=Mock(return_value=baseline))
        abi = dict(gpuUuid=identity[4:], gpu="NVIDIA Test Device", gpuVramBytes=baseline["total"],
                   cudaAvailable=True, cuda="12.8", offline=True, yolo=dict(task="detect", parameters=1))
        self.assertFalse(verify.matches_device(abi | dict(gpuUuid="wrong"), baseline))
        self.assertFalse(verify.matches_device(abi | dict(gpuVramBytes=0), baseline))
        records, extras = read_lock()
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
                  patch.object(verify.subprocess, "run", return_value=SimpleNamespace(returncode=0,
                                                                                      stdout=json.dumps(evaluator))),
                  patch.object(verify.subprocess, "check_output", side_effect=[json.dumps(abi), "driver"]),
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
                        tileSize=128, batchSize=1, splitSha256="1" * 64, gradientAccumulation=1, seed=1, epochs=1, maxSteps=1,
                        vramBudgetMiB=100, exportFormat="safetensors", assetSha256=assets)
        self.freeze()
        self.job = dict(status=gpu.POLICY, image=gpu.GPU_IMAGE, trainerSha256=gpu.VISION_SHA,
                        directory=str(self.root), mode="vision", driver=self.cfg, allocatorFraction=.5,
                        nvmlLimitBytes=100 * gpu.MIB, nvmlPollMs=25, cgroupRamBytes=512 * gpu.MIB, timeoutMs=10000)

    def freeze(self):
        data = json.dumps(dict(task="object_detection", tileSize=128, scenes=self.scenes, splitSha256=self.cfg["splitSha256"])).encode()
        (self.root / "eval/vision-fit.json").write_bytes(data)
        self.cfg["manifestSha256"] = sha256(data).hexdigest()

    def test_only_pinned_driver_and_frozen_fit_inputs(self):
        (self.root / "custom.py").touch()
        (self.root / "test").mkdir()
        mounts, cmd = gpu.prepare(self.job, self.root, self.inputs)
        self.assertEqual(mounts, ["--entrypoint=/opt/python/bin/python3.12", f"--volume={self.inputs}:/fit:ro,Z"])
        self.assertEqual(cmd, ["-IB", "/fit/driver.py"])
        self.assertIn(f"vision: '{gpu.VISION_SHA}'", (runner.parent / "geoai-lab/src/trainer.ts").read_text())
        self.assertEqual(sha256((self.inputs / "driver.py").read_bytes()).hexdigest(), gpu.VISION_SHA)
        self.assertEqual({p.name for p in self.inputs.iterdir()}, {"assets", "fit.json", "driver.py", "params.json"})

    def test_onnx_export_and_cpu_readback_use_the_same_task_output(self):
        import numpy as np
        import runpy
        from unittest.mock import MagicMock

        export = runpy.run_path(str(runner / "host/vision_driver.py"))["export_model"]
        tensor = np.zeros((1, 1, 1, 1), dtype=np.float32)
        model, sample, torch, ort, utils, graph = (MagicMock() for _ in range(6))
        model.state_dict.return_value = {"weight": MagicMock()}
        model.return_value.numpy.return_value = tensor
        sample.numpy.return_value = tensor
        graph._export_onnx.return_value = (b"graph", {}, False, None)
        utils._model_to_graph.return_value = (graph, {}, None)
        session = ort.InferenceSession.return_value
        session.run.return_value = [tensor]
        for driver in gpu.VISION:
            detection = driver == "yolo11"
            with (self.subTest(driver=driver), patch.dict(sys.modules, {
                    "torch.onnx._internal.torchscript_exporter": MagicMock(utils=utils)}),
                  patch.dict(export.__globals__, np=np, torch=torch, ort=ort, OUT=self.inputs, size=1,
                             fmt="onnx", cfg=dict(id=driver), detection=detection)):
                export(model, sample)
                output = ["boxes" if detection else "scores"]
                utils._model_to_graph.assert_called_with(model, (sample,), input_names=["images"], output_names=output)
                session.run.assert_called_with(output, {"images": tensor})
                self.assertEqual((self.inputs / "model.onnx").read_bytes(), b"graph")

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

    def regression(self):
        import numpy as np

        del self.cfg["gradientAccumulation"]
        self.cfg.update(id="pytorch_pixel_regression", task="continuous_regression", framework="pytorch",
                        backbone="small_fcn_v1", amp=True, gradAccumSteps=4, loss="huber", unit="m",
                        exportFormat="onnx", assetSha256={})
        fit = dict(task=self.cfg["task"], crs="EPSG:32650", tileSize=128, tileOverlap=16, unit="m",
                   assetSha256=self.cfg["assetSha256"], splitSha256=self.cfg["splitSha256"])
        for split in ("train", "val"):
            fit[split] = {}
            for role in ("rasters", "labels", "mask"):
                path = f"eval/{split}-{role}.npy"
                fit[split][role] = path
                shape = (2, 3, 128, 128) if role == "rasters" else (2, 128, 128)
                array = np.ones(shape, dtype="u1" if role == "mask" else "<f4")
                array[0] = 0
                np.save(self.root / path, array, allow_pickle=False)
                self.cfg["assetSha256"][path] = sha256((self.root / path).read_bytes()).hexdigest()
        path = "eval/val-windows.json"
        fit["val"]["windows"] = path
        (self.root / path).write_text(json.dumps([dict(id="v", row=0, col=c) for c in (0, 112)]))
        self.cfg["assetSha256"][path] = sha256((self.root / path).read_bytes()).hexdigest()
        self.freeze_fit(fit)
        return fit

    def freeze_fit(self, fit):
        data = json.dumps(fit).encode()
        (self.root / self.cfg["tileManifest"]).write_bytes(data)
        self.cfg["manifestSha256"] = sha256(data).hexdigest()

    def test_regression_mounts_only_bound_arrays_and_windows_and_skips_empty_windows(self):
        import numpy as np
        import vision_driver as worker

        fit = self.regression()
        (self.root / "holdout").mkdir()
        (self.root / "holdout/labels.npy").touch()
        gpu.prepare(self.job, self.root, self.inputs)
        self.assertEqual({str(p.relative_to(self.inputs)) for p in self.inputs.rglob("*") if p.is_file()},
                         {"fit.json", "driver.py", "static_eval.py", "params.json", *self.cfg["assetSha256"]})
        self.assertEqual(sha256((self.inputs / "static_eval.py").read_bytes()).hexdigest(), gpu.STATIC_EVAL_SHA)
        with patch.multiple(worker, FIT=self.inputs, size=128, np=np, create=True):
            for split in ("train", "val"):
                samples = worker.regression_samples(fit[split])
                self.assertEqual(len(samples), 1)
                self.assertEqual(samples[0][-1], 128**2)
            path = self.inputs / fit["train"]["mask"]
            for mask in (np.zeros((2, 128, 128), dtype="u1"), np.full((2, 128, 128), 2, dtype="u1"),
                         np.ones((2, 64, 128), dtype="u1"), np.ones((2, 128, 128), dtype="<f4")):
                np.save(path, mask, allow_pickle=False)
                with self.assertRaises(ValueError):
                    worker.regression_samples(fit["train"])
            with path.open("wb") as stream:
                np.lib.format.write_array_header_1_0(stream, dict(shape=(1,), descr="|O", fortran_order=False))
            with self.assertRaises(ValueError):
                worker.regression_samples(fit["train"])

    def test_validation_uses_6144_first_valid_pixels_for_two_overlapping_tiles(self):
        import numpy as np
        from math import sqrt
        from types import SimpleNamespace
        import vision_driver as worker

        class Vector(np.ndarray):
            """CPU adapter for the reductions used by the CUDA validation loop."""
            def double(self):
                return self.astype(np.float64)

            def cpu(self):
                return self

            def isfinite(self):
                return np.isfinite(self)

            def square(self):
                return np.square(self)

            def abs(self):
                return np.abs(self)

            def sqrt(self):
                return np.sqrt(self)

            def std(self, *, correction):
                return np.asarray(self).std(ddof=correction)

        def values(_model, batch):
            (features, labels, selected, _), = batch
            return features[0][selected].view(Vector), labels[selected].view(Vector)

        # Reverse manifest order. The left tile wins the overlap even though it appears last.
        windows = [dict(id="scene", row=0, col=c) for c in (32, 0)]
        paths = dict(windows="windows.json", rasters="x.npy", labels="y.npy", mask="mask.npy")
        (self.inputs / paths["windows"]).write_text(json.dumps(windows))
        grid = (2, 64, 64)
        x = np.zeros((2, 1, 64, 64), dtype="<f4")
        x[0] = 1
        for role, data in (("rasters", x), ("labels", np.zeros(grid, dtype="<f4")), ("mask", np.ones(grid, dtype="u1"))):
            np.save(self.inputs / paths[role], data, allow_pickle=False)
        torch = SimpleNamespace(cat=lambda rows: np.concatenate(rows).view(Vector))
        with patch.multiple(worker, FIT=self.inputs, size=64, np=np, torch=torch, regression_values=values, create=True):
            samples = worker.regression_samples(paths)
            self.assertEqual(sum(item[3] for item in samples), 6144)
            self.assertEqual([item[3] for item in samples], [2048, 4096])
            metrics = worker.regression_validation(SimpleNamespace(eval=lambda: None), samples,
                                                   lambda x, y, reduction: np.square(x-y).sum())
            self.assertEqual(metrics["val_rmse"], sqrt(1/3))
            self.assertAlmostEqual(metrics["val_ubrmse"], sqrt(2/9))
            self.assertEqual(metrics["val_loss"], 1/3)
            self.assertEqual(metrics["mae"], 1/3)
            self.assertNotIn("r2", metrics)

    def test_regression_rejects_unbound_split_or_modified_window_positions(self):
        fit = self.regression()
        for digest in (None, "2" * 64):
            self.freeze_fit(fit | dict(splitSha256=digest))
            with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
                gpu.prepare(self.job, self.root, self.inputs)
        self.freeze_fit(fit)
        (self.root / fit["val"]["windows"]).write_text("[]")
        with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
            gpu.prepare(self.job, self.root, self.inputs)

    def test_regression_rejects_script_loss_format_and_holdout_substitution_before_launch(self):
        fit = self.regression()
        for patch in (dict(amp=False), dict(loss="custom"), dict(script="pass"), dict(precision="fp32"),
                      dict(backbone="custom"), dict(gradAccumSteps=0), dict(exportFormat="safetensors"),
                      dict(exportFormat="json"), dict(unit=" m")):
            with self.assertRaisesRegex(gpu.Stop, "CONFIG"):
                gpu.prepare(self.job | dict(driver=self.cfg | patch), self.root, self.inputs)
        for patch in (dict(unit="K"), dict(test={}), dict(assetSha256={}),
                      dict(val=fit["val"] | dict(labels="holdout/labels.npy"))):
            self.freeze_fit(fit | patch)
            with self.assertRaisesRegex(gpu.Stop, "INVALID_INPUT"):
                gpu.prepare(self.job, self.root, self.inputs)
        self.freeze_fit(fit)
        (self.root / fit["train"]["labels"]).write_bytes(b"replacement")
        with self.assertRaisesRegex(gpu.Stop, "INPUT_CHANGED"):
            gpu.prepare(self.job, self.root, self.inputs)

    def test_regression_publication_binds_single_graph_and_final_validation(self):
        self.regression()
        out = self.inputs
        metrics = dict(val_rmse=2.1, val_ubrmse=1.1, val_loss=1.3, mae=1.8, r2=-2.0, huber=1.3)
        row = dict(epoch=1, loss=1.4, tile_size=128, batch_size=1, **metrics)
        (out / "metrics.jsonl").write_text(json.dumps(row) + "\n")
        (out / "model.onnx").write_bytes(b"graph")
        result = dict(driver=self.cfg["id"], uuid=self.identity, steps=1, splitSha256=self.cfg["splitSha256"], testVisible=False,
                      unit="m", opset=17, validation=metrics,
                      sha256={p.name: sha256(p.read_bytes()).hexdigest() for p in out.iterdir()})
        (out / "result.json").write_text(json.dumps(result | dict(splitSha256="0" * 64)))
        with self.assertRaisesRegex(gpu.Stop, "SPLIT_MISMATCH"):
            gpu.verify_output(out, self.job)
        for patch in (dict(opset=18), dict(sha256={}), dict(validation=metrics | dict(val_rmse=1)), dict(unit="K")):
            (out / "result.json").write_text(json.dumps(result | patch))
            with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
                gpu.verify_output(out, self.job)
        (out / "result.json").write_text(json.dumps(result))
        extra = out / "model.safetensors"
        extra.touch()
        with self.assertRaisesRegex(gpu.Stop, "OUTPUT_QC_FAILED"):
            gpu.verify_output(out, self.job)
        extra.unlink()
        gpu.verify_output(out, self.job)
        manifest = (out / "manifest.json").read_bytes()
        self.assertEqual(json.loads(manifest)["splitSha256"], self.cfg["splitSha256"])
        self.assertEqual(json.loads((out / "receipt.json").read_text())["output"]["sha256"], sha256(manifest).hexdigest())
        files = json.loads(manifest)["files"]
        self.assertEqual(next(f["sha256"] for f in files if f["path"] == "model.onnx"), result["sha256"]["model.onnx"])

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
                record = dict(driver=self.cfg["id"], uuid=self.identity, steps=1, splitSha256=self.cfg["splitSha256"], testVisible=False)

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
        result = dict(driver=self.cfg["id"], uuid=self.identity, steps=1, splitSha256=self.cfg["splitSha256"], testVisible=False,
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
