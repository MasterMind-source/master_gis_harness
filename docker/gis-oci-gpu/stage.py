"""Stage offline wheels and CPython 3.12 with an explicit repo-local GIS_GPU_SPATIAL directory."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import zipfile

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from wheel_lock import read_lock


def spatial_sources(repo):
    """Validate the approved pyproj and Shapely trees before writing the build context."""
    value = os.environ.get("GIS_GPU_SPATIAL")
    if not value:
        sys.exit("Set GIS_GPU_SPATIAL to an approved dependency directory inside the repository")
    candidate = Path(value).absolute()
    if repo not in Path(os.path.abspath(candidate)).parents:
        sys.exit("GIS_GPU_SPATIAL must point inside the repository")
    try:
        spatial = candidate.resolve(strict=True)
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(f"Invalid GIS_GPU_SPATIAL directory: {error}")
    if repo not in spatial.parents or not spatial.is_dir():
        sys.exit("GIS_GPU_SPATIAL must resolve to a directory inside the repository")

    sources = {}
    for module, pin in (("pyproj", "pyproj-3.7.1"), ("shapely", "shapely-2.1.1")):
        metadata = spatial / (pin + ".dist-info")
        directories = (metadata, spatial / module, spatial / (module + ".libs"))
        for directory in directories:
            if directory.is_symlink() or not directory.is_dir():
                sys.exit(f"GIS_GPU_SPATIAL requires a real directory at {directory.name}")
            for item in directory.rglob("*"):
                if item.is_symlink() or not (item.is_file() or item.is_dir()):
                    sys.exit(f"GIS_GPU_SPATIAL entries must be regular files or directories: {item.relative_to(spatial)}")
        if not (metadata / "RECORD").is_file():
            sys.exit(f"GIS_GPU_SPATIAL is missing {metadata.name}/RECORD")
        sources[pin] = directories
    return sources


repo = here.parents[1]
spatial = spatial_sources(repo)
records, extras = read_lock()
directory = Path(os.environ.get("GIS_GPU_WHEELHOUSE", Path.home() / ".cache/gis-oci-gpu/v7"))
evaluation = sys.argv[2:] == ["evaluate"]
if evaluation:
    extras = {}
    packages = {"onnxruntime", "numpy", "pillow", "packaging", "certifi"}
    records = {pin: digest for pin, digest in records.items() if pin.split("-")[0] in packages}
archives = {}
for file, sha in extras.items():
    archives[file] = (directory / file).read_bytes()
    if hashlib.sha256(archives[file]).hexdigest() != sha:
        raise SystemExit("Wheel digest mismatch: " + file)
temp = Path(sys.argv[1])
opt = temp / "context/opt"
site = opt / "python/lib/python3.12/site-packages"
cache = Path(os.environ.get("UV_CACHE_DIR", Path.home() / ".cache/uv")) / "archive-v0"
python = Path.home() / ".local/share/uv/python/cpython-3.12.13-linux-x86_64-gnu"
ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "*.a", "site-packages")
shutil.copytree(python, opt / "python", symlinks=True, ignore=ignore)
site.mkdir()
pins = {}
for pin, expected in records.items():
    options = sorted(cache.glob("*/" + pin + ".dist-info"))
    wheel = next((p for p in options if re.search(
        r"Tag: (?:py3-|cp312-cp312-|cp3(?:[6-9]|1[012])-abi3-)", (p / "WHEEL").read_text())), None)
    if not wheel:
        raise SystemExit("Missing cp312 uv wheel: " + pin)
    pins[pin] = hashlib.sha256((wheel / "RECORD").read_bytes()).hexdigest()
    if expected and pins[pin] != expected:
        raise SystemExit("uv RECORD digest mismatch: " + pin)
    if expected and any((site / item.name).exists() for item in wheel.parent.iterdir()):
        raise SystemExit("Duplicate uv package path: " + pin)
    shutil.copytree(wheel.parent, site, dirs_exist_ok=True, ignore=ignore)
for name, sources in spatial.items():
    for source in sources:
        shutil.copytree(source, site / source.name, ignore=ignore)
    pins[name] = hashlib.sha256((site / (name + ".dist-info/RECORD")).read_bytes()).hexdigest()
for file, data in archives.items():
    with zipfile.ZipFile(io.BytesIO(data)) as wheel:
        for entry in wheel.infolist():
            target = site / entry.filename
            if (site not in target.resolve().parents or target.suffix == ".pth" or
                    (not entry.is_dir() and target.exists())):
                raise SystemExit("Unsafe or duplicate wheel path in " + file)
        wheel.extractall(site)
shutil.copytree(repo / "packages/gis/geoai-lab/python/gis_geoai_kit", site / "gis_geoai_kit", ignore=ignore)
if evaluation:
    shutil.copyfile(here / "evaluate_yolo.py", opt / "evaluate_yolo.py")
    (temp / "staging.json").write_text(json.dumps(dict(
        evaluatorSha256=hashlib.sha256((opt / "evaluate_yolo.py").read_bytes()).hexdigest(),
        wheelRecordSha256=pins)))
    sys.exit(0)
worker = temp / "context/yolo_detect.py"
shutil.copyfile(here / worker.name, worker)
shutil.copyfile(here / "approved.py", opt / "approved.py")
trainer = hashlib.sha256((opt / "approved.py").read_bytes()).hexdigest()
(temp / "staging.json").write_text(json.dumps(dict(
    trainerSha256=trainer, yoloSha256=hashlib.sha256(worker.read_bytes()).hexdigest(),
    wheelRecordSha256=pins, extraWheels=extras)))
