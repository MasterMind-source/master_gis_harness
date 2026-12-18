"""Check the locked GPU ABI and initialize YOLO offline under an exclusive device lease."""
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
import ultralytics, thop, pandas, cpuinfo, tqdm, cv2
from importlib.metadata import version
torch.set_num_threads(1)
model = ultralytics.YOLO("yolo11n.yaml", verbose=False)
print(json.dumps(dict(python=sys.version, cuda=torch.version.cuda, torch=torch.__version__,
    cudaAvailable=torch.cuda.is_available(), gpu=torch.cuda.get_device_name(0), torchvision=torchvision.__version__,
    cudnn=torch.backends.cudnn.version(), safetensors=safetensors.__version__, onnxruntime=onnxruntime.__version__,
    ultralytics=ultralytics.__version__, ultralytics_thop=version("ultralytics-thop"), opencv=cv2.__version__,
    yolo=dict(config="yolo11n.yaml", task=model.task, parameters=sum(p.numel() for p in model.model.parameters())),
    numpy=numpy.__version__, pyproj=pyproj.__version__, shapely=shapely.__version__)))
"""
path = Path(sys.argv[1]) / "gpu_image_build.json"
result = json.loads(path.read_text())
records, extras = read_lock()
staging = result["staging"]
if staging["extraWheels"] != extras or any(
        digest and staging["wheelRecordSha256"].get(pin) != digest for pin, digest in records.items()):
    sys.exit("Staged wheels differ from wheels.txt")
fd = gpu.reserve()
try:
    nv = gpu.Nvidia()
    baseline = nv.sample()
    if baseline["pids"] or (gpu.STATE / "quarantine").exists():
        sys.exit("GPU busy or quarantined")
    if result["id"] != gpu.docker("image", "inspect", "gis-oci-gpu:v7", "--format", "{{.Id}}"):
        sys.exit("GPU image ID mismatch")
    cmd = ["run", "--rm", *gpu.limits(4 * 1024**3), *gpu.devices(), "--entrypoint=/opt/python/bin/python3.12",
           result["id"], "-IBc", probe]
    abi = json.loads(subprocess.check_output(["docker", *cmd], text=True, timeout=60).splitlines()[-1])
    result.update(abi=abi, probe=cmd, after=gpu.settled(nv, baseline["used"]),
                  driver=subprocess.check_output(["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"], text=True).strip(),
                  dockerVersion=gpu.docker("version", "--format", "{{.Server.Version}}"))
    mismatches = [name for name in ("torch", "torchvision", "safetensors", "onnxruntime")
                  if f"{name}-{abi[name]}" not in records]
    mismatches.extend(name for name in ("ultralytics", "ultralytics_thop")
                      if f"{name}-{abi[name]}-py3-none-any.whl" not in extras)
    if not abi["cudaAvailable"] or abi["cuda"] != "12.8" or abi["gpu"] != "NVIDIA GeForce RTX 4060 Laptop GPU":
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
