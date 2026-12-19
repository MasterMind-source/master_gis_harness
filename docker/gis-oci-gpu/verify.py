"""Check the locked GPU ABI and initialize YOLO offline under an exclusive device lease."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
sys.path.insert(0, str(here.parents[1] / "packages/gis/sandbox-runner/host"))
import gpu
from wheel_lock import read_lock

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
eval_probe = """
from hashlib import sha256
from importlib.util import find_spec
import json
from pathlib import Path
import gis_geoai_kit.evaluate, onnxruntime
from PIL import Image
print(json.dumps(dict(onnxruntime=onnxruntime.__version__,
    evaluatorSha256=sha256(Path("/opt/evaluate_yolo.py").read_bytes()).hexdigest(),
    trainers=[p for p in ("approved.py", "yolo_detect.py") if (Path("/opt") / p).exists()],
    trainingModules=[p for p in ("torch", "ultralytics") if find_spec(p)])))
"""


def matches_device(abi, baseline):
    identity = abi["gpuUuid"].removeprefix("GPU-").lower()
    return ("GPU-" + identity == baseline["uuid"] and
            0 < abi["gpuVramBytes"] <= baseline["total"])


def main():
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
    eval_cmd = ["run", "--rm", *gpu.limits(2 * 1024**3), "--entrypoint=/opt/python/bin/python3.12",
                evaluation["id"], "-IBc", eval_probe]
    eval_abi = json.loads(subprocess.check_output(["docker", *eval_cmd], text=True, timeout=60))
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
        if not abi["offline"] or eval_abi["trainers"] or eval_abi["trainingModules"]:
            mismatches.append("offline trainer or isolated evaluator")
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
