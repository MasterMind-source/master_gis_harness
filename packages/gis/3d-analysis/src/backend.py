"""Isolated fixed-function adapter for Fedora's SFCGAL C API."""
import ctypes as c
from hashlib import file_digest
import json
import math
from pathlib import Path
import re
import resource
from decimal import Decimal
import sys


def limit():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 384 * 1024 * 1024
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for key, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_FSIZE, 0),
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_CPU, 2),
        (resource.RLIMIT_NOFILE, 32),
    ):
        resource.setrlimit(key, (value, value))


def sha(path):
    with open(path, "rb") as source:
        return file_digest(source, "sha256").hexdigest()


def call(lib, name, args, result):
    fn = getattr(lib, "sfcgal_" + name)
    fn.argtypes = args
    fn.restype = result
    return fn


def initialize(profile):
    for path, digest in profile["libraries"].items():
        if sha(path) != digest:
            raise ValueError("BACKEND_CHANGED")
    c.CDLL("/approved/libgmpxx.so.4", mode=c.RTLD_GLOBAL)
    lib = c.CDLL("/approved/libSFCGAL.so.2.0.0")
    call(lib, "init", [], None)()
    if call(lib, "version", [], c.c_char_p)().decode("ascii") != profile["version"]:
        raise ValueError("BACKEND_CHANGED")
    full = call(lib, "full_version", [], c.c_char_p)().decode("ascii")
    if full != profile["fullVersion"]:
        raise ValueError("BACKEND_CHANGED")
    return lib


NUMBER = rb"(-?(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,9})?)"
POINT = re.compile(rb"[ \t]*POINT[ \t]+Z[ \t]*\([ \t]*" +
                   rb"[ \t]+".join([NUMBER] * 3) + rb"[ \t]*\)[ \t]*(?:\r?\n)?")


def checked_point(raw):
    if not 0 < len(raw) <= 512:
        raise ValueError("BUDGET_EXCEEDED")
    match = POINT.fullmatch(raw)
    if not match:
        raise ValueError("UNSUPPORTED_GEOMETRY")
    if any(abs(Decimal(n.decode("ascii"))) > 1_000_000 for n in match.groups()):
        raise ValueError("BUDGET_EXCEEDED")
    return raw.strip(b" \t\r\n")


def distance(lib, inputs):
    ptr = c.c_void_p
    parse = call(lib, "io_read_wkt", [c.c_char_p, c.c_size_t], ptr)
    delete = call(lib, "geometry_delete", [ptr], None)
    point_type = call(lib, "geometry_type_id", [ptr], c.c_int)
    is_3d = call(lib, "geometry_is_3d", [ptr], c.c_int)
    empty = call(lib, "geometry_is_empty", [ptr], c.c_int)
    valid = call(lib, "geometry_is_valid", [ptr], c.c_int)
    geometries = []
    try:
        for raw in inputs:
            geom = parse(raw, len(raw))
            if not geom:
                raise ValueError("UNSUPPORTED_GEOMETRY")
            geometries.append(geom)
            if point_type(geom) != 1 or not is_3d(geom) or empty(geom) or not valid(geom):
                raise ValueError("UNSUPPORTED_GEOMETRY")
        value = call(lib, "geometry_distance_3d", [ptr, ptr], c.c_double)(*geometries)
        if not math.isfinite(value) or value < 0:
            raise ValueError("QC_FAILED")
        return value
    finally:
        for geom in geometries:
            delete(geom)


def main():
    limit()
    interfaces = {line.split(":", 1)[0].strip() for line in Path("/proc/net/dev").read_text().splitlines()[2:]}
    if interfaces != {"lo"}:
        return {"status": "error", "code": "BACKEND_FAILED"}
    profile = json.loads(Path("/app/backend-profile.json").read_bytes())
    try:
        lib = initialize(profile)
    except (OSError, AttributeError, UnicodeError, ValueError):
        return {"status": "error", "code": "BACKEND_CHANGED"}
    if sys.argv[1:] == ["--probe"]:
        known = distance(lib, (b"POINT Z (0 0 0)", b"POINT Z (3 4 12)"))
        return {"status": "ready"} if known == 13 else {"status": "error", "code": "QC_FAILED"}
    if len(sys.argv) != 1:
        return {"status": "error", "code": "BACKEND_FAILED"}
    try:
        inputs = []
        for name in ("left.wkt", "right.wkt"):
            with (Path("/input") / name).open("rb") as source:
                raw = source.read(513)
            inputs.append(checked_point(raw))
        return {"status": "ok", "distance_m": distance(lib, inputs)}
    except ValueError as error:
        return {"status": "error", "code": str(error)}
    except OSError:
        return {"status": "error", "code": "BACKEND_FAILED"}


if __name__ == "__main__":
    print(json.dumps(main(), allow_nan=False, separators=(",", ":")))
