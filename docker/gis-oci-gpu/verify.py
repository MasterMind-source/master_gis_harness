"""Verify the local eval runtime with --eval-only or verify both images from build receipts."""
from hashlib import sha256
from importlib.util import find_spec
import json
import os
from pathlib import Path
import subprocess
import sys

here = Path(__file__).resolve().parent
EVAL_PYTHON = "/opt/python/bin/python3.12"

probe = """
import sys, json, torch, torchvision, safetensors, onnxruntime, numpy, pyproj, shapely
import gis_geoai_kit.evaluate
from hashlib import sha256
from pathlib import Path
import ultralytics, thop, pandas, cpuinfo, tqdm, cv2
from importlib.metadata import version
torch.set_num_threads(1)
model = ultralytics.YOLO("yolo11n.yaml", verbose=False)
props = torch.cuda.get_device_properties(0)
print(json.dumps(dict(python=sys.version, gpuUuid=str(props.uuid), gpuVramBytes=props.total_memory,
    trainerSha256=sha256(Path("/opt/approved.py").read_bytes()).hexdigest(),
    yoloSha256=sha256(Path("/opt/yolo_detect.py").read_bytes()).hexdigest(),
    offline=not ultralytics.utils.ONLINE and not ultralytics.utils.AUTOINSTALL, cuda=torch.version.cuda, torch=torch.__version__,
    cudaAvailable=torch.cuda.is_available(), gpu=torch.cuda.get_device_name(0), torchvision=torchvision.__version__,
    cudnn=torch.backends.cudnn.version(), safetensors=safetensors.__version__, onnxruntime=onnxruntime.__version__,
    ultralytics=ultralytics.__version__, ultralytics_thop=version("ultralytics-thop"), opencv=cv2.__version__,
    yolo=dict(config="yolo11n.yaml", task=model.task, parameters=sum(p.numel() for p in model.model.parameters())),
    numpy=numpy.__version__, pyproj=pyproj.__version__, shapely=shapely.__version__)))
"""


def eval_runtime():
    """Return the Python 3.12 evaluator's offline inventory and staged files."""
    from importlib.metadata import distributions
    import platform

    import gis_geoai_kit.evaluate
    import numpy
    import onnxruntime
    import pyproj
    import shapely
    from PIL import Image

    opt = Path("/opt")
    return dict(
        python=platform.python_version(),
        packages=dict(sorted((dist.metadata["Name"], dist.version) for dist in distributions())),
        onnxruntime=onnxruntime.__version__,
        providers=onnxruntime.get_available_providers(),
        evaluatorSha256=sha256((opt / "evaluate_yolo.py").read_bytes()).hexdigest(),
        trainers=[p for p in ("approved.py", "yolo_detect.py") if (opt / p).exists()],
    )


def print_eval_runtime():
    """Print the evaluator inventory and fail if isolation or CPU inference support is missing."""
    abi = eval_runtime()
    abi["forbiddenPackageAuditScope"] = f"eval entrypoint Python 3.12 ({EVAL_PYTHON})"
    abi["trainingModules"] = [name for name in ("torch", "ultralytics", "sklearn", "scipy") if find_spec(name)]
    print(json.dumps(abi, sort_keys=True))
    if abi["trainers"] or abi["trainingModules"]:
        sys.exit("Unexpected training files or modules in the evaluator")
    if "CPUExecutionProvider" not in abi["providers"]:
        sys.exit("ONNX Runtime lacks CPUExecutionProvider")


def run_eval(image, limits):
    """Run this verifier with the local evaluator's interpreter and verify the worker digest."""
    cmd = ["docker", "run", "--rm", *limits, "-i", f"--entrypoint={EVAL_PYTHON}",
           image, "-IB", "-", "--eval-runtime"]
    output = subprocess.run(cmd, input=Path(__file__).read_text(), text=True,
                            stdout=subprocess.PIPE, timeout=60)
    if output.returncode:
        sys.exit(output.stdout.strip() or f"Evaluator verification exited with status {output.returncode}")
    abi = json.loads(output.stdout)
    if abi["evaluatorSha256"] != sha256((here / "evaluate_yolo.py").read_bytes()).hexdigest():
        sys.exit("Evaluator image worker differs from evaluate_yolo.py")
    return abi


def matches_device(abi, baseline):
    identity = abi["gpuUuid"].removeprefix("GPU-").lower()
    return ("GPU-" + identity == baseline["uuid"] and
            0 < abi["gpuVramBytes"] <= baseline["total"])


def main():
    if sys.argv[1:] == ["--eval-runtime"]:
        print_eval_runtime()
        return

    sys.path.insert(0, str(here))
    sys.path.insert(0, str(here.parents[1] / "packages/gis/sandbox-runner/host"))
    import gpu
    from wheel_lock import read_lock

    if sys.argv[1:] == ["--eval-only"]:
        image = gpu.docker("image", "inspect", "gis-oci-eval:v7", "--format", "{{.Id}}")
        if image != gpu.EVAL_IMAGE:
            sys.exit("Evaluation image ID mismatch between gis-oci-eval:v7 and pinned EVAL_IMAGE")
        abi = run_eval(gpu.EVAL_IMAGE, gpu.limits(2 * 1024**3))
        print(json.dumps(dict(abi, imageId=gpu.EVAL_IMAGE), sort_keys=True))
        return

    if len(sys.argv) != 2:
        sys.exit("Usage: verify.py --eval-only | BUILD_RECEIPT_DIRECTORY")
    path = Path(sys.argv[1]) / "gpu_image_build.json"
    result = json.loads(path.read_text())
    records, extras = read_lock()
    staging = result["staging"]
    if staging["extraWheels"] != extras or any(
            digest and staging["wheelRecordSha256"].get(pin) != digest for pin, digest in records.items()):
        sys.exit("Staged wheels differ from wheels.txt")
    evaluation = json.loads(path.with_name("gis-oci-eval.json").read_text())
    if evaluation["id"] != gpu.docker("image", "inspect", "gis-oci-eval:v7", "--format", "{{.Id}}"):
        sys.exit("Evaluation image ID mismatch")
    eval_abi = run_eval(evaluation["id"], gpu.limits(2 * 1024**3))
    result["evaluation"] = dict(id=evaluation["id"], abi=eval_abi)
    identity = gpu.device_uuid()
    fd = gpu.reserve(identity)
    try:
        nv = gpu.Nvidia(identity)
        baseline = nv.sample()
        if baseline["pids"] or (gpu.STATE / identity / "quarantine").exists():
            sys.exit("GPU busy or quarantined")
        if result["id"] != gpu.docker("image", "inspect", "gis-oci-gpu:v7", "--format", "{{.Id}}"):
            sys.exit("GPU image ID mismatch")
        cmd = ["run", "--rm", *gpu.limits(4 * 1024**3), *gpu.devices(nv), "--entrypoint=/opt/python/bin/python3.12",
               result["id"], "-IBc", probe]
        abi = json.loads(subprocess.check_output(["docker", *cmd], text=True, timeout=60).splitlines()[-1])
        result.update(abi=abi, probe=cmd, after=gpu.settled(nv, gpu.used_mib(baseline)),
                      driver=subprocess.check_output(["nvidia-smi", "--id=" + identity, "--query-gpu=driver_version", "--format=csv,noheader"], text=True).strip(),
                      dockerVersion=gpu.docker("version", "--format", "{{.Server.Version}}"))
        mismatches = [name for name in ("torch", "torchvision", "safetensors", "onnxruntime")
                      if f"{name}-{abi[name]}" not in records]
        mismatches.extend(name for name in ("ultralytics", "ultralytics_thop")
                          if f"{name}-{abi[name]}-py3-none-any.whl" not in extras)
        for file, key in (("approved.py", "trainerSha256"), ("yolo_detect.py", "yoloSha256"),
                          ("evaluate_yolo.py", "evaluatorSha256")):
            digest = sha256((here / file).read_bytes()).hexdigest()
            if key == "evaluatorSha256":
                valid = eval_abi[key] == evaluation["staging"][key] == digest
            else:
                valid = abi[key] == staging[key] == digest
            if not valid:
                mismatches.append(file)
        if not abi["offline"]:
            mismatches.append("offline trainer")
        if eval_abi["onnxruntime"] != abi["onnxruntime"]:
            mismatches.append("ONNX Runtime")
        if not abi["cudaAvailable"] or abi["cuda"] != "12.8" or not matches_device(abi, baseline):
            mismatches.append("CUDA device")
        if abi["yolo"]["task"] != "detect" or abi["yolo"]["parameters"] <= 0:
            mismatches.append("YOLO initialization")
        result["status"] = "ABI_MISMATCH" if mismatches else "PASS"
        path.write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps(abi))
        if mismatches:
            sys.exit("ABI mismatch: " + ", ".join(mismatches))
    finally:
        os.close(fd)


if __name__ == "__main__":
    main()
