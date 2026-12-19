"""Run an approved ODM stage and collect only its declared products."""
import json
from pathlib import Path
import re
import resource
from shutil import copyfile
import socket
import stat
import subprocess
import sys
import warnings
from zipfile import ZIP_DEFLATED, ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from recipe_snapshot import RecipeError, resolve_recipe

PROFILE = Path(__file__).resolve().with_name('backend-profile.json')
CLI = ["/code/venv/bin/python3", "-B", "/code/run.py"]
OUTPUT = Path("/output")
PRODUCTS = {
    "orthophoto": ("odm_orthophoto/odm_orthophoto.tif", "orthophoto.tif"),
    "dsm": ("odm_dem/dsm.tif", "dsm.tif"),
    "dtm": ("odm_dem/dtm.tif", "dtm.tif"),
    "dense_pointcloud": ("odm_georeferencing/odm_georeferenced_model.laz", "pointcloud.laz"),
    "quality_report": ("odm_report/report.pdf", "report.pdf"),
}


class Rejected(ValueError):
    pass


def check(condition, code="BACKEND_RESULT_MISMATCH"):
    if not condition:
        raise Rejected(code)


def run(arguments):
    # Raw ODM diagnostics may contain image metadata. Keep them inside scratch.
    with Path("/tmp/odm.log").open("xb") as log:
        child = subprocess.run([*CLI, *arguments], stdin=subprocess.DEVNULL,
                               stdout=log, stderr=subprocess.STDOUT, check=False)
    return child.returncode


def probe(profile):
    check(run(["--version"]) == 0, "BACKEND_UNAVAILABLE")
    text = Path("/tmp/odm.log").read_text(encoding="utf-8").strip()
    check(text == "ODM " + profile["version"], "BACKEND_UNAVAILABLE")
    return dict(status="ready", version=profile["version"])


def command_for(operation, values, projects):
    """Build the fixed CLI argv for one admitted ODM stage."""
    argv = ["--project-path", str(projects), "survey", "--end-with"]
    if operation == "dataset":
        return argv + ["dataset", "--max-concurrency", "1"]
    stages = {"orthophoto": "odm_orthophoto", "dsm": "odm_dem", "dtm": "odm_dem",
              "dense_pointcloud": "odm_georeferencing", "textured_model": "mvs_texturing",
              "quality_report": "odm_report"}
    check(operation in stages, "CAPABILITY_NOT_APPROVED")
    argv += [stages[operation], "--max-concurrency", "1", "--feature-quality", "low", "--pc-quality", "lowest"]
    if operation == "orthophoto":
        argv += ["--orthophoto-resolution", str(values["resolution_cm"])]
    if operation in ("dsm", "dtm"):
        argv += ["--" + operation, "--dem-resolution", str(values["resolution_cm"])]
    if operation == "textured_model":
        argv += ["--use-3dmesh"]
    return argv


def product_file(path, project, limit):
    info = path.lstat()
    check(path.resolve() == path and path.is_relative_to(project) and stat.S_ISREG(info.st_mode)
          and info.st_nlink == 1 and 0 < info.st_size <= limit)
    return info.st_size


def collect_product(project, operation, limit):
    if operation == "dataset":
        return
    if operation == "textured_model":
        directory = project / "odm_texturing"
        files = sorted(path for path in directory.iterdir()
                       if re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}\.(?:obj|mtl|png|jpg|jpeg)", path.name))
        kinds = {path.suffix for path in files}
        check(2 <= len(files) <= 64 and {".obj", ".mtl"} <= kinds and bool(kinds & {".png", ".jpg", ".jpeg"}))
        check(sum(product_file(path, project, limit) for path in files) <= limit)
        with ZipFile(OUTPUT / "textured-model.zip", "x", compression=ZIP_DEFLATED) as archive:
            for path in files:
                archive.write(path, path.name)
        return
    source, name = PRODUCTS[operation]
    path = project / source
    product_file(path, project, limit)
    with path.open("rb") as file:
        magic = file.read(5)
    check(magic.startswith({"laz": (b"LASF",), "pdf": (b"%PDF-",), "tif": (b"II*\x00", b"MM\x00*")}[name.rsplit(".", 1)[1]]))
    copyfile(path, OUTPUT / name)


def inspect(limits, operation, values, identity):
    from PIL import Image

    entries = sorted(Path('/input/images').iterdir())
    check(limits["minImages"] <= len(entries) <= limits["maxImages"], "INVALID_DATASET")
    declared = {}
    total_pixels = 0
    total_bytes = 0
    Image.MAX_IMAGE_PIXELS = limits["maxImagePixels"]
    for path in entries:
        mode = path.lstat().st_mode
        check(re.fullmatch(r"frame-[0-9]{3}\.jpg", path.name) and stat.S_ISREG(mode), "INVALID_DATASET")
        size = path.stat().st_size
        total_bytes += size
        check(0 < size <= limits["maxImageBytes"] and total_bytes <= limits["maxInputBytes"], "LIMIT_EXCEEDED")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(path, formats=["JPEG"]) as im:
                    width, height = im.size
                    total_pixels += width * height
                    check(0 < width * height <= limits["maxImagePixels"]
                          and total_pixels <= limits["maxTotalPixels"], "LIMIT_EXCEEDED")
                    check(im.mode in ("RGB", "L"), "UNSUPPORTED_IMAGE")
                    im.load()
                    declared[path.name] = (width, height)
        except (Image.DecompressionBombWarning, Image.DecompressionBombError) as error:
            raise Rejected("LIMIT_EXCEEDED") from error
        except (OSError, SyntaxError, ValueError) as error:
            if isinstance(error, Rejected):
                raise
            raise Rejected("UNSUPPORTED_IMAGE") from error
    projects = Path("/tmp/datasets" if operation == "dataset" else "/tmp/recipe-projects")
    projects.mkdir(exist_ok=True)
    project = projects / "survey"
    project.mkdir()
    (project / "images").symlink_to('/input/images', target_is_directory=True)
    argv = command_for(operation, values, projects)
    code = run(argv)
    check(code == 0, "BACKEND_FAILED")
    results = project / "images.json"
    info = results.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_size <= limits["maxFileBytes"])
    with results.open(encoding="utf-8") as f:
        inventory = json.load(f)
    check(type(inventory) is list and len(inventory) == len(entries))
    observed = {}
    for photo in inventory:
        name, width, height = (photo[key] for key in ("filename", "width", "height"))
        check(name in declared and name not in observed
              and type(width) is int and type(height) is int and declared[name] == (width, height))
        observed[name] = dict(name=name, width=width, height=height)
    collect_product(project, operation, limits["recipeFileBytes"])
    return dict(status="ok", images=[observed[key] for key in sorted(observed)], total_pixels=total_pixels,
                recipe=identity, argv=argv)


def main():
    profile = json.loads(PROFILE.read_text())
    limits = profile["limits"]
    try:
        probe_only = sys.argv[1:] == ["--probe"]
        operation, values, identity = ("dataset", {}, None) if probe_only else resolve_recipe(json.load(sys.stdin).get("recipe"))
        return worker(profile, limits, probe_only, operation, values, identity)
    except (Rejected, RecipeError) as error:
        return dict(status="error", code=str(error))
    except (OSError, KeyError, TypeError, ValueError, ImportError):
        return dict(status="error", code="BACKEND_FAILED")


def worker(profile, limits, probe_only, operation, values, identity):
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    recipe_run = operation != "dataset"
    for kind, value in ((resource.RLIMIT_AS, as_limit),
                        (resource.RLIMIT_CPU, limits["recipeCpuSeconds" if recipe_run else "cpuSeconds"]),
                        (resource.RLIMIT_CORE, 0),
                        (resource.RLIMIT_FSIZE, limits["recipeFileBytes" if recipe_run else "maxFileBytes"])):
        resource.setrlimit(kind, (value, value))
    check({name for _, name in socket.if_nameindex()} == {"lo"}, "BACKEND_UNAVAILABLE")
    check(Path("/code/VERSION").read_text().strip() == profile["version"], "BACKEND_UNAVAILABLE")
    return probe(profile) if probe_only else inspect(limits, operation, values, identity)


if __name__ == "__main__":
    print(json.dumps(main(), separators=(",", ":"), allow_nan=False))
