"""One offline ABI probe, with a lease and no input volumes."""
import json
from pathlib import Path
import os
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/gis/sandbox-runner/host"))
import gpu

probe = """
import sys, json, torch, torchvision, safetensors, onnxruntime, numpy, pyproj, shapely
import gis_geoai_kit.evaluate
from importlib.util import find_spec
ultra = None
if find_spec("ultralytics"):
    import ultralytics
    ultra = ultralytics.__version__
print(json.dumps(dict(python=sys.version, cuda=torch.version.cuda, torch=torch.__version__,
    cudaAvailable=torch.cuda.is_available(), gpu=torch.cuda.get_device_name(0), torchvision=torchvision.__version__,
    cudnn=torch.backends.cudnn.version(), safetensors=safetensors.__version__, onnxruntime=onnxruntime.__version__,
    ultralytics=ultra, numpy=numpy.__version__, pyproj=pyproj.__version__, shapely=shapely.__version__)))
"""
path = Path(sys.argv[1]) / "gpu_image_build.json"
result = json.loads(path.read_text())
fd = gpu.reserve()
try:
    nv = gpu.Nvidia()
    baseline = nv.sample()
    assert not baseline["pids"] and not (gpu.STATE / "quarantine").exists()
    assert result["id"] == gpu.docker("image", "inspect", "gis-oci-gpu:v7", "--format", "{{.Id}}")
    cmd = ["run", "--rm", *gpu.limits(4 * 1024**3), *gpu.devices(), "--entrypoint=/opt/python/bin/python3.12",
           result["id"], "-IBc", probe]
    abi = json.loads(gpu.docker(*cmd).splitlines()[-1])
    result.update(abi=abi, probe=cmd, after=gpu.settled(nv, baseline["used"]),
                  driver=subprocess.check_output(["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"], text=True).strip(),
                  dockerVersion=gpu.docker("version", "--format", "{{.Server.Version}}"))
    result["status"] = "PASS" if abi["ultralytics"] else "MISSING_ULTRALYTICS"
    assert abi["cudaAvailable"] and abi["gpu"] == "NVIDIA GeForce RTX 4060 Laptop GPU"
    path.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(abi))
    if not abi["ultralytics"]:
        sys.exit("Missing Ultralytics wheel")
finally:
    os.close(fd)
