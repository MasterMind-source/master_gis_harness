"""Exercise offline staging and evaluator checks without Docker or a wheel cache."""
from contextlib import chdir, redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile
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
        for name in ("stage.py", "evaluate_yolo.py", "wheel_lock.py", "approved.py", "yolo_detect.py"):
            shutil.copyfile(here / name, self.stage.with_name(name))
        self.stage.with_name("wheels.txt").write_text("numpy-2.4.4\n")

        self.python = workspace / "custom-python"
        (self.python / "lib/python3.12").mkdir(parents=True)
        self.executable = self.python / "bin/python3.12"
        self.executable.parent.mkdir()
        self.executable.write_bytes(elf(62))
        self.executable.chmod(0o755)
        self.abi = dict(
            implementation="cpython", version=[3, 12], machine="x86_64", prefix=str(self.python),
            soabi="cpython-312-x86_64-linux-gnu", extensionSuffix=".cpython-312-x86_64-linux-gnu.so",
            platform="linux-x86_64",
        )
        self.dynamic = {}
        self.uv = workspace / "uv"
        wheel = self.uv / "archive-v0/numpy/numpy-2.4.4.dist-info"
        wheel.mkdir(parents=True)
        self.tag = wheel / "WHEEL"
        self.tag.write_text("Tag: cp312-cp312-manylinux_2_28_x86_64\n")
        (wheel / "RECORD").touch()
        (self.repo / "packages/gis/geoai-lab/python/gis_geoai_kit").mkdir(parents=True)

        for module, pin in (("pyproj", "pyproj-3.7.1"), ("shapely", "shapely-2.1.1")):
            metadata = self.spatial / f"{pin}.dist-info"
            metadata.mkdir(parents=True)
            (metadata / "WHEEL").write_text("Tag: cp312-cp312-manylinux_2_28_x86_64\n")
            (metadata / "RECORD").write_text(f"{module}/__init__.py,,\n")
            (self.spatial / module).mkdir()
            (self.spatial / module / "__init__.py").touch()
            (self.spatial / f"{module}.libs").mkdir()

    def run_stage(self, spatial=None, *, evaluation=True, **overrides):
        env = dict(HOME=str(self.home), UV_CACHE_DIR=str(self.uv), GIS_GPU_PYTHON_ROOT=str(self.python))
        if spatial is not None:
            env["GIS_GPU_SPATIAL"] = str(spatial)
        argv = [str(self.stage), str(self.output), *(["evaluate"] if evaluation else []), "--target-arch", "amd64"]

        def probe(cmd, **options):
            if cmd[0] == "readelf":
                return self.dynamic.get(Path(cmd[-1]).name, "")
            self.assertEqual(cmd[0], str(self.executable))
            self.assertEqual(options["env"]["LD_LIBRARY_PATH"], str(self.python / "lib"))
            return json.dumps(self.abi)

        with (patch.dict(os.environ, env | overrides, clear=True), patch.object(sys, "argv", argv),
              patch.object(sys, "path", sys.path[:]), patch.dict(sys.modules), chdir(self.repo),
              patch.object(subprocess, "check_output", side_effect=probe) as run):
            sys.modules.pop("wheel_lock", None)
            runpy.run_path(str(self.stage), run_name="__main__")
            self.assertEqual(run.call_args_list[0].args[0][0], str(self.executable))

    def assert_stage_rejected(self, spatial, message, **overrides):
        with self.assertRaisesRegex(SystemExit, message):
            self.run_stage(spatial, **overrides)
        self.assertFalse((self.output / "staging.json").exists())
        if self.output.exists():
            shutil.rmtree(self.output)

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
        self.run_stage(Path("spatial"))
        staging = json.loads((self.output / "staging.json").read_text())
        self.assertEqual(staging["targetArch"], "amd64")
        self.assertEqual(staging["pythonAbi"], self.abi)
        self.assertEqual(set(staging["wheelRecordSha256"]), {"numpy-2.4.4", "pyproj-3.7.1", "shapely-2.1.1"})
        site = self.output / "context/opt/python/lib/python3.12/site-packages"
        self.assertTrue((site / "pyproj/__init__.py").is_file())
        self.assertTrue((site / "shapely/__init__.py").is_file())

    def test_rejects_missing_root_and_wrong_interpreter_elf(self):
        self.assert_stage_rejected(self.spatial, "Set GIS_GPU_PYTHON_ROOT", GIS_GPU_PYTHON_ROOT="")
        self.executable.write_bytes(elf(183))
        self.assert_stage_rejected(self.spatial, "ELF architecture mismatch")

    def test_rejects_reported_architecture_and_cpython_abi_mismatch(self):
        for key, invalid in (("machine", "aarch64"), ("implementation", "pypy"), ("version", [3, 11]),
                             ("soabi", "cpython-312d-x86_64-linux-gnu"),
                             ("extensionSuffix", ".cpython-311-x86_64-linux-gnu.so")):
            with self.subTest(key=key), patch.dict(self.abi, {key: invalid}):
                self.assert_stage_rejected(self.spatial, "GPU Python architecture or CPython ABI mismatch")

    def test_wrong_wheel_tags_are_rejected_for_uv_and_spatial_wheels(self):
        for tag in ("cp312-cp312-manylinux_2_28_aarch64", "cp313-cp313-manylinux_2_28_x86_64",
                    "cp312-cp312-musllinux_1_2_x86_64"):
            with self.subTest(tag=tag):
                self.tag.write_text(f"Tag: {tag}\n")
                self.assert_stage_rejected(self.spatial, "No uv wheel matches the architecture, CPython ABI")
        self.tag.write_text("Tag: cp38-abi3-manylinux_2_28_x86_64\n")
        (self.spatial / "pyproj-3.7.1.dist-info/WHEEL").write_text("Tag: cp311-cp311-linux_x86_64\n")
        self.assert_stage_rejected(self.spatial, "Wheel architecture or CPython ABI mismatch in pyproj")

    def test_rejects_native_artifacts_even_with_matching_wheel_tags(self):
        bad_extension = self.tag.parent.parent / "wrong.cpython-311-x86_64-linux-gnu.so"
        bad_extension.write_bytes(elf(62))
        self.assert_stage_rejected(self.spatial, "CPython ABI mismatch in extension")
        bad_extension.unlink()
        (self.spatial / "shapely.libs/wrong.so.0").write_bytes(elf(183))
        self.assert_stage_rejected(self.spatial, "ELF architecture mismatch")

    def test_rejects_linked_python_abi_even_when_extension_tag_matches(self):
        extension = self.tag.parent.parent / "native.cpython-312-x86_64-linux-gnu.so"
        extension.write_bytes(elf(62))
        self.dynamic[extension.name] = " 0x1 (NEEDED) Shared library: [libpython3.11.so.1.0]"
        self.assert_stage_rejected(self.spatial, r"CPython ABI mismatch in shared library libpython3\.11")

    def test_rejects_archived_native_artifacts_declared_as_pure(self):
        wheelhouse = self.home / "wheelhouse"
        wheelhouse.mkdir(parents=True)
        archive = wheelhouse / "fixture-1.0-py3-none-any.whl"
        with ZipFile(archive, "w") as wheel:
            wheel.writestr("fixture-1.0.dist-info/WHEEL", "Tag: py3-none-any\n")
            wheel.writestr("fixture/native", elf(183))
        digest = sha256(archive.read_bytes()).hexdigest()
        self.stage.with_name("wheels.txt").write_text(f"numpy-2.4.4\n{archive.name} {digest}\n")
        self.assert_stage_rejected(self.spatial, "Unexpected native binary in pure wheel", evaluation=False,
                                   GIS_GPU_WHEELHOUSE=str(wheelhouse))


def elf(machine):
    return b"\x7fELF\x02\x01\x01" + bytes(11) + machine.to_bytes(2, "little")


class BuildTest(unittest.TestCase):
    build = Path(__file__).resolve().parents[1] / "build.py"

    def test_arm64_never_uses_amd64_lock(self):
        with TemporaryDirectory() as temp:
            output = Path(temp) / "report"
            script = Path(temp) / "build.py"
            shutil.copyfile(self.build, script)
            (script.parent / "build-locks").mkdir()
            shutil.copyfile(self.build.parent / "build-locks/amd64.json", script.parent / "build-locks/amd64.json")
            self.assertFalse((script.parent / "build-locks/arm64.json").exists())
            result = subprocess.run(
                [sys.executable, "-IB", str(script), "gis-oci-sci", str(output), "--target-arch", "arm64"],
                capture_output=True, text=True, timeout=10,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Missing or invalid arm64 build lock arm64.json", result.stderr)
            self.assertFalse(output.exists())

    def test_generator_writes_deterministic_locks_accepted_by_build(self):
        generator = runpy.run_path(str(self.build.with_name("generate-lock.py")))
        load_lock = runpy.run_path(str(self.build))["load_lock"]
        with TemporaryDirectory() as temp:
            root = Path(temp)
            gpu = self.lock_fixture(root)
            for arch, name in (("amd64", "requirements.lock"), ("arm64", "requirements.arm64.lock")):
                with self.subTest(arch=arch):
                    requirements = root / "gis-oci-sci" / name
                    requirements.write_text(f"example==1.2.3 --hash=sha256:{'1' * 64}\n")
                    result = subprocess.CompletedProcess([], 0, stdout=f"linux {arch} sha256:{'2' * 64}\n")
                    args = ["--target-arch", arch]
                    lock_file = root / "build-locks" / f"{arch}.json"
                    with patch.object(generator["subprocess"], "run", return_value=result) as inspect:
                        generator["main"](args, root=root)
                        first = lock_file.read_bytes()
                        generator["main"](args, root=root)
                        self.assertEqual(lock_file.read_bytes(), first)
                        generator["main"]([*args, "--check"], root=root)
                        self.assertEqual(inspect.call_args.args[0], ["docker", "image", "inspect", "--format",
                                                                    "{{.Os}} {{.Architecture}} {{.Id}}", "gis-oci-cpu:v7"])
                        self.assertEqual(inspect.call_args.kwargs["timeout"], 15)
                    with patch.dict(load_lock.__globals__, HERE=root):
                        lock, parsed_requirements, _ = load_lock(arch, True, True)
                    self.assertEqual(parsed_requirements, requirements.read_bytes())
                    self.assertEqual(lock, dict(targetArch=arch,
                                               scientificRequirementsSha256=sha256(parsed_requirements).hexdigest(),
                                               gpuWheelsSha256=sha256((gpu / "wheels.txt").read_bytes()).hexdigest(),
                                               gpuBaseId="sha256:" + "2" * 64))

    def lock_fixture(self, root):
        (root / "build-locks").mkdir()
        (root / "gis-oci-sci").mkdir()
        gpu = root / "gis-oci-gpu"
        gpu.mkdir()
        for name in ("wheel_lock.py", "wheels.txt"):
            shutil.copyfile(self.build.parent / "gis-oci-gpu" / name, gpu / name)
        return gpu

    def test_generator_fails_closed_for_unlocked_inputs_and_wrong_base(self):
        generator = runpy.run_path(str(self.build.with_name("generate-lock.py")))
        with TemporaryDirectory() as temp:
            root = Path(temp)
            gpu = self.lock_fixture(root)
            lock_file = root / "build-locks/arm64.json"
            lock_file.write_text("{}\n")
            args = ["--target-arch", "arm64"]
            requirements = root / "gis-oci-sci/requirements.arm64.lock"
            (requirements.parent / "requirements.lock").write_text(f"example==1 --hash=sha256:{'1' * 64}\n")
            with patch.object(generator["subprocess"], "run") as inspect:
                for input_text, message in ((None, requirements.name), ("example==1\n", "requires exact package pins")):
                    if input_text:
                        requirements.write_text(input_text)
                    with patch("sys.stderr", new_callable=io.StringIO) as err, self.assertRaises(SystemExit):
                        generator["main"](args, root=root)
                    self.assertIn(message, err.getvalue())
                inspect.assert_not_called()
                requirements.write_text(f"example==1 --hash=sha256:{'1' * 64}\n")
                for stdout in (f"linux amd64 sha256:{'2' * 64}", "linux arm64 sha256:bad"):
                    inspect.return_value = subprocess.CompletedProcess([], 0, stdout=stdout)
                    with patch("sys.stderr", new_callable=io.StringIO) as err, self.assertRaises(SystemExit):
                        generator["main"](args, root=root)
                    self.assertIn("valid image ID for linux/arm64", err.getvalue())
                inspect.return_value = subprocess.CompletedProcess([], 0, stdout=f"linux arm64 sha256:{'2' * 64}")
                with patch("sys.stderr", new_callable=io.StringIO) as err, self.assertRaises(SystemExit):
                    generator["main"]([*args, "--check"], root=root)
                self.assertIn("differs from the inspected image or lock inputs", err.getvalue())
                inspect.reset_mock()
                (gpu / "wheels.txt").write_text("fake-1-py3-none-any.whl no-hash\n")
                with patch("sys.stderr", new_callable=io.StringIO) as err, self.assertRaises(SystemExit):
                    generator["main"](args, root=root)
                self.assertIn("Invalid GPU wheel lock syntax", err.getvalue())
                inspect.assert_not_called()
            self.assertEqual(lock_file.read_text(), "{}\n")

    def test_rejects_lock_with_wrong_arch_or_changed_requirements(self):
        build = runpy.run_path(str(self.build))
        load_lock = build["load_lock"]
        with TemporaryDirectory() as temp, patch.dict(load_lock.__globals__, HERE=Path(temp)):
            (Path(temp) / "build-locks").mkdir()
            (Path(temp) / "gis-oci-sci").mkdir()
            lock = Path(temp) / "build-locks/arm64.json"
            lock.write_text('{"targetArch":"amd64"}')
            with self.assertRaisesRegex(SystemExit, "expected targetArch=arm64"):
                load_lock("arm64", True, False)
            arm_requirements = Path(temp) / "gis-oci-sci/requirements.arm64.lock"
            amd_requirements = Path(temp) / "gis-oci-sci/requirements.lock"
            amd_requirements.write_bytes(b"amd64 requirements")
            arm_requirements.write_bytes(b"arm64 requirements")
            lock.write_text(json.dumps(dict(
                targetArch="arm64", scientificRequirementsSha256=sha256(arm_requirements.read_bytes()).hexdigest(),
                gpuWheelsSha256="0"*64, gpuBaseId="sha256:" + "0"*64,
            )))
            self.assertEqual(load_lock("arm64", True, False)[1], b"arm64 requirements")
            arm_requirements.write_bytes(b"changed")
            with self.assertRaisesRegex(SystemExit, "SHA-256 mismatch for requirements.arm64.lock"):
                load_lock("arm64", True, False)

    def test_resource_limits_and_report_use_the_same_effective_inputs(self):
        build = runpy.run_path(str(self.build))
        main = build["main"]
        globals_ = main.__globals__
        calls = []
        base = json.loads((self.build.parent / "build-locks/amd64.json").read_text())["gpuBaseId"]
        info = dict(Id=base, Os="linux", Architecture="amd64", RepoTags=["fixture"], Size=100, RepoDigests=[])
        initial = dict(availableKiB=9 * 1024**2, ramKiB=1024, swapKiB=0)

        def monitor(cmd, env, peaks):
            calls.append((cmd, env))
            if cmd[0] == "systemd-run":
                temp = Path(cmd[cmd.index("--target-arch") - 1])
                (temp / "staging.json").write_text('{"targetArch":"amd64"}')

        with TemporaryDirectory() as temp:
            output = Path(temp) / "report"
            argv = [str(self.build), "gis-oci-gpu", str(output), "--target-arch", "amd64",
                    "--memory-gib", "6", "--host-headroom-gib", "3", "--cpus", "2", "--threads", "3"]
            with (patch.object(sys, "argv", argv), patch.dict(globals_, monitor=monitor, sample=lambda: initial),
                  patch.object(subprocess, "check_output", side_effect=[json.dumps([info]), json.dumps([info]), ""])):
                main()
            report = json.loads((output / "gpu_image_build.json").read_text())
        (stage, env), (docker, _) = calls
        self.assertIn("--platform=linux/amd64", docker)
        self.assertIn("--memory=6g", docker)
        self.assertIn("--memory-swap=6g", docker)
        self.assertIn("--cpu-quota=200000", docker)
        self.assertIn("CPUQuota=200%", stage)
        self.assertIn("MemoryMax=6G", stage)
        self.assertIn("MemorySwapMax=0", stage)
        self.assertEqual(stage[-2:], ["--target-arch", "amd64"])
        self.assertEqual(env["MAKEFLAGS"], "-j3")
        self.assertEqual(env["UV_CONCURRENT_BUILDS"], "3")
        self.assertEqual(report["requestedTargetArch"], "amd64")
        self.assertEqual(report["targetArch"], "amd64")
        self.assertEqual(report["platform"], "linux/amd64")
        self.assertEqual(report["architectureLock"]["file"], "build-locks/amd64.json")
        self.assertEqual(report["memoryGiB"], 6)
        self.assertEqual(report["hostHeadroomGiB"], 3)
        self.assertEqual(report["minimumHostAvailableGiB"], 9)
        self.assertEqual(report["cpuQuota"], 2)
        self.assertEqual(report["threads"], 3)
        self.assertEqual(report["stagingThreads"], 3)
        self.assertEqual(report["swapGiB"], 0)
        self.assertEqual(report["command"], docker)

    def test_rejects_out_of_bounds_resources_before_building(self):
        for flag, value in (("--memory-gib", "0"), ("--host-headroom-gib", "0"), ("--cpus", "9"), ("--threads", "17")):
            with self.subTest(flag=flag):
                result = subprocess.run(
                    [sys.executable, "-IB", str(self.build), "gis-oci-sci", "unused", flag, value],
                    capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn(flag, result.stderr)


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
