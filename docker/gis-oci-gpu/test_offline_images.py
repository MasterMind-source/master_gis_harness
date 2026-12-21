"""Exercise offline staging and evaluator checks without Docker or a wheel cache."""
from contextlib import redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import verify


class SpatialStageTest(unittest.TestCase):
    def setUp(self):
        workspace = Path(self.enterContext(TemporaryDirectory()))
        self.repo = workspace / "repo"
        self.spatial = self.repo / "spatial"
        self.outside = workspace / "external"
        self.output = workspace / "output"
        self.home = workspace / "home"
        self.stage = self.repo / "docker/gis-oci-gpu/stage.py"
        self.stage.parent.mkdir(parents=True)
        here = Path(__file__).resolve().parent
        for name in ("stage.py", "evaluate_yolo.py", "wheel_lock.py"):
            shutil.copyfile(here / name, self.stage.with_name(name))
        self.stage.with_name("wheels.txt").write_text("numpy-2.4.4\n")

        python = self.home / ".local/share/uv/python/cpython-3.12.13-linux-x86_64-gnu"
        (python / "lib/python3.12").mkdir(parents=True)
        self.uv = workspace / "uv"
        wheel = self.uv / "archive-v0/numpy/numpy-2.4.4.dist-info"
        wheel.mkdir(parents=True)
        (wheel / "WHEEL").write_text("Tag: cp312-cp312-manylinux_2_28_x86_64\n")
        (wheel / "RECORD").touch()
        (self.repo / "packages/gis/geoai-lab/python/gis_geoai_kit").mkdir(parents=True)

        for module, pin in (("pyproj", "pyproj-3.7.1"), ("shapely", "shapely-2.1.1")):
            metadata = self.spatial / f"{pin}.dist-info"
            metadata.mkdir(parents=True)
            (metadata / "RECORD").write_text(f"{module}/__init__.py,,\n")
            (self.spatial / module).mkdir()
            (self.spatial / module / "__init__.py").touch()
            (self.spatial / f"{module}.libs").mkdir()

    def run_stage(self, spatial=None):
        env = dict(os.environ, HOME=str(self.home), UV_CACHE_DIR=str(self.uv))
        env.pop("GIS_GPU_SPATIAL", None)
        if spatial is not None:
            env["GIS_GPU_SPATIAL"] = str(spatial)
        return subprocess.run([sys.executable, "-IB", str(self.stage), str(self.output), "evaluate"],
                              cwd=self.repo, env=env, capture_output=True, text=True, timeout=10)

    def assert_stage_rejected(self, spatial, message):
        result = self.run_stage(spatial)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertFalse(self.output.exists())

    def test_requires_explicit_directory(self):
        self.assert_stage_rejected(None, "Set GIS_GPU_SPATIAL")

    def test_rejects_outer_directory_and_symlink_escape(self):
        self.spatial.rename(self.outside)
        (self.outside / "child").mkdir()
        link = self.repo / "link"
        link.symlink_to(self.outside / "child", target_is_directory=True)
        self.spatial.symlink_to(self.outside, target_is_directory=True)
        self.assert_stage_rejected(Path("../external"), "must point inside the repository")
        self.assert_stage_rejected(self.spatial, "must resolve to a directory inside the repository")
        self.assert_stage_rejected(link / "../pyproj", "must resolve to a directory inside the repository")

    def test_rejects_missing_record_and_linked_package_file(self):
        record = self.spatial / "pyproj-3.7.1.dist-info/RECORD"
        record.unlink()
        self.assert_stage_rejected(self.spatial, "is missing pyproj-3.7.1.dist-info/RECORD")
        record.touch()
        self.outside.touch()
        (self.spatial / "shapely.libs/linked.so").symlink_to(self.outside)
        self.assert_stage_rejected(self.spatial, "entries must be regular files or directories")

    def test_stages_explicit_repo_local_directory(self):
        result = self.run_stage(Path("spatial"))
        self.assertEqual(result.returncode, 0, result.stderr)
        staging = json.loads((self.output / "staging.json").read_text())
        self.assertEqual(set(staging["wheelRecordSha256"]), {"numpy-2.4.4", "pyproj-3.7.1", "shapely-2.1.1"})
        site = self.output / "context/opt/python/lib/python3.12/site-packages"
        self.assertTrue((site / "pyproj/__init__.py").is_file())
        self.assertTrue((site / "shapely/__init__.py").is_file())


class EvalVerifyTest(unittest.TestCase):
    def test_eval_only_rejects_retagging_and_runs_the_pinned_id(self):
        host = Path(verify.__file__).resolve().parents[2] / "packages/gis/sandbox-runner/host"
        with patch.object(sys, "path", [str(host), *sys.path]), patch.object(sys, "argv", ["verify.py", "--eval-only"]):
            import gpu

            with (patch.object(gpu, "docker", return_value="sha256:" + "0"*64) as inspect,
                  patch.object(verify, "run_eval", return_value={}) as run):
                with self.assertRaisesRegex(SystemExit, "image ID mismatch"):
                    verify.main()
                inspect.assert_called_once_with("image", "inspect", "gis-oci-eval:v7", "--format", "{{.Id}}")
                run.assert_not_called()
                inspect.return_value = gpu.EVAL_IMAGE
                with redirect_stdout(io.StringIO()) as out:
                    verify.main()
                run.assert_called_once_with(gpu.EVAL_IMAGE, gpu.limits(2 * 1024**3))
                self.assertEqual(json.loads(out.getvalue())["imageId"], gpu.EVAL_IMAGE)

    def test_rejects_training_files_or_modules_and_missing_cpu_provider(self):
        abi = dict(trainers=[], providers=["CPUExecutionProvider"])
        with (patch.object(verify, "eval_runtime", return_value=abi.copy()),
              patch.object(verify, "find_spec", return_value=None),
              redirect_stdout(io.StringIO()) as out):
            verify.print_eval_runtime()
        self.assertEqual(json.loads(out.getvalue()), abi | dict(trainingModules=[],
                         forbiddenPackageAuditScope="eval entrypoint Python 3.12 (/opt/python/bin/python3.12)"))
        for update, modules, message in (
            (dict(trainers=["approved.py"]), set(), "Unexpected training"),
            ({}, {"torch"}, "Unexpected training"),
            ({}, {"sklearn"}, "Unexpected training"),
            ({}, {"scipy"}, "Unexpected training"),
            (dict(providers=["AzureExecutionProvider"]), set(), "lacks CPUExecutionProvider"),
        ):
            with (self.subTest(update=update, modules=modules),
                  patch.object(verify, "eval_runtime", return_value=abi | update),
                  patch.object(verify, "find_spec", side_effect=modules.__contains__)):
                with redirect_stdout(io.StringIO()), self.assertRaisesRegex(SystemExit, message):
                    verify.print_eval_runtime()

    def test_runs_verifier_offline_and_checks_evaluator_digest(self):
        script = Path(verify.__file__)
        digest = sha256(script.with_name("evaluate_yolo.py").read_bytes()).hexdigest()
        abi = dict(evaluatorSha256=digest)
        limits = ["--pull=never", "--network=none"]
        process = subprocess.CompletedProcess([], 0, stdout=json.dumps(abi))
        with patch.object(verify.subprocess, "run", return_value=process) as run:
            self.assertEqual(verify.run_eval("gis-oci-eval:v7", limits), abi)
            cmd, = run.call_args.args
            self.assertEqual(cmd[:5], ["docker", "run", "--rm", *limits])
            self.assertEqual(cmd[-4:], ["gis-oci-eval:v7", "-IB", "-", "--eval-runtime"])
            self.assertEqual(run.call_args.kwargs["input"], script.read_text())
            process.stdout = json.dumps(dict(evaluatorSha256="wrong"))
            with self.assertRaisesRegex(SystemExit, "worker differs"):
                verify.run_eval("gis-oci-eval:v7", limits)


if __name__ == "__main__":
    unittest.main()
