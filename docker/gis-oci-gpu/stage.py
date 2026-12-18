"""Stage locked, extracted uv wheels on Fedora with the local CPython 3.12 runtime."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import zipfile

here = Path(__file__).resolve().parent
repo = here.parents[1]
temp = Path(sys.argv[1])
opt = temp / "context/opt"
site = opt / "python/lib/python3.12/site-packages"
cache = Path(os.environ.get("UV_CACHE_DIR", Path.home() / ".cache/uv")) / "archive-v0"
python = Path.home() / ".local/share/uv/python/cpython-3.12.13-linux-x86_64-gnu"
spatial = Path(os.environ.get("GIS_GPU_SPATIAL", repo.parent /
    "runs/gis-internship-validation/20261218T171835Z_v7_stage2/w6-odm.bundle/rootfs/code/venv/lib/python3.12/site-packages"))
ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "*.a", "site-packages")
shutil.copytree(python, opt / "python", symlinks=True, ignore=ignore)
site.mkdir()
pins = {}
for pin in (here / "wheels.txt").read_text().split():
    options = sorted(cache.glob("*/" + pin + ".dist-info"))
    wheel = next((p for p in options if re.search(
        r"Tag: (?:py3-|cp312-cp312-|cp3(?:[6-9]|1[012])-abi3-)", (p / "WHEEL").read_text())), None)
    if not wheel:
        raise SystemExit("Missing cp312 uv wheel: " + pin)
    shutil.copytree(wheel.parent, site, dirs_exist_ok=True, ignore=ignore)
    pins[pin] = hashlib.sha256((wheel / "RECORD").read_bytes()).hexdigest()
for name in ["pyproj-3.7.1", "shapely-2.1.1"]:
    for suffix in [name + ".dist-info", name.split("-")[0], name.split("-")[0] + ".libs"]:
        shutil.copytree(spatial / suffix, site / suffix, ignore=ignore)
    pins[name] = hashlib.sha256((site / (name + ".dist-info/RECORD")).read_bytes()).hexdigest()
# Only unpack operator-pinned offline additions. Do not let an extra wheel shadow the runtime.
extras = {}
if "GIS_GPU_WHEELHOUSE" in os.environ:
    directory = Path(os.environ["GIS_GPU_WHEELHOUSE"]).resolve()
    for row in (directory / "SHA256SUMS").read_text().splitlines():
        sha, file = row.split()
        if not re.fullmatch(r"[\w.+-]+\.whl", file) or not re.fullmatch(r"[0-9a-f]{64}", sha):
            raise SystemExit("Invalid wheel manifest")
        with (directory / file).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != sha:
                raise SystemExit("Wheel digest mismatch")
            with zipfile.ZipFile(stream) as wheel:
                for entry in wheel.infolist():
                    target = site / entry.filename
                    if (site not in target.resolve().parents or target.suffix == ".pth" or
                            (not entry.is_dir() and target.exists())):
                        raise SystemExit("Unsafe or duplicate wheel path")
                wheel.extractall(site)
        extras[file] = sha
shutil.copytree(repo / "packages/gis/geoai-lab/python/gis_geoai_kit", site / "gis_geoai_kit", ignore=ignore)
shutil.copyfile(here / "approved.py", opt / "approved.py")
trainer = hashlib.sha256((opt / "approved.py").read_bytes()).hexdigest()
(temp / "staging.json").write_text(json.dumps(dict(trainerSha256=trainer, wheelRecordSha256=pins, extraWheels=extras)))
