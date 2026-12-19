"""Run the fixed ODM dataset stage and return a bounded inventory."""
import json
from pathlib import Path
import re
import resource
import socket
import stat
import subprocess
import sys
import warnings

PROFILE = Path('/app/backend-profile.json')
CLI = ["/code/venv/bin/python3", "-B", "/code/run.py"]
PROJECT = Path("/tmp/datasets/survey")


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


def inspect(limits):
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
    PROJECT.mkdir()
    (PROJECT / "images").symlink_to('/input/images', target_is_directory=True)
    code = run(["--project-path", "/tmp/datasets", "survey", "--end-with", "dataset", "--max-concurrency", "1"])
    check(code == 0, "BACKEND_FAILED")
    results = PROJECT / "images.json"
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
    return dict(status="ok", images=[observed[key] for key in sorted(observed)], total_pixels=total_pixels)


def main():
    profile = json.loads(PROFILE.read_text())
    limits = profile["limits"]
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in ((resource.RLIMIT_AS, as_limit), (resource.RLIMIT_CPU, limits["cpuSeconds"]),
                        (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, limits["maxFileBytes"])):
        resource.setrlimit(kind, (value, value))
    try:
        check({name for _, name in socket.if_nameindex()} == {"lo"}, "BACKEND_UNAVAILABLE")
        check(Path("/code/VERSION").read_text().strip() == profile["version"], "BACKEND_UNAVAILABLE")
        reply = probe(profile) if sys.argv[1:] == ["--probe"] else inspect(limits)
    except Rejected as error:
        reply = dict(status="error", code=str(error))
    except (OSError, KeyError, TypeError, ValueError, ImportError):
        reply = dict(status="error", code="BACKEND_FAILED")
    print(json.dumps(reply, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
