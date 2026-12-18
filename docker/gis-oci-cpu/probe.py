"""Run as the non-root job UID with a read-only filesystem."""

import ctypes
import ctypes.util
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import traceback

results = {}
errors = {}


def run(*cmd, env=None, statuses=(0,)):
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env=env)
    text = (result.stdout + result.stderr).strip()
    if result.returncode not in statuses:
        raise RuntimeError(cmd, result.returncode, text[:2000])
    return text


def check(name, probe):
    try:
        results[name] = probe()
    except Exception:
        errors[name] = traceback.format_exc()


def base():
    import numpy
    import scipy.linalg
    from osgeo import gdal, ogr, osr
    from qgis.core import Qgis
    import psycopg

    gdal.UseExceptions()
    assert ogr.GetDriverByName("GPKG") and scipy.linalg.det(numpy.eye(3)) == 1
    return dict(
        python=platform.python_version(),
        glibc=platform.libc_ver(),
        gdal=gdal.VersionInfo("RELEASE_NAME"),
        ogr="GPKG",
        proj=".".join(str(getattr(osr, "GetPROJVersion" + v)()) for v in ("Major", "Minor", "Micro")),
        numpy=numpy.__version__,
        scipy=scipy.__version__,
        pyqgis=Qgis.QGIS_VERSION,
        psycopg=psycopg.__version__,
        libpq=psycopg.pq.version(),
    )


def sfcgal():
    lib = ctypes.CDLL("/approved/libSFCGAL.so.2.0.0")
    lib.sfcgal_init()
    lib.sfcgal_full_version.restype = ctypes.c_char_p
    return lib.sfcgal_full_version().decode()


def rtk():
    usage = run("rnx2rtkp", "-?", statuses=(0, 1))
    data = Path("/usr/bin/rnx2rtkp").read_bytes()
    assert "usage: rnx2rtkp" in usage and b"2.4.3" in data
    assert (
        hashlib.sha256(data).hexdigest() == "bc22e5f2b8ca860842f6faa461cc3db8bc704097bcb7ac8eb65c6e46af4690ba"
    )
    return dict(
        version="2.4.3 b34",
        sha256=hashlib.sha256(data).hexdigest(),
        evidence="embedded version and ext-rtklib profile digest",
    )


def otb():
    apps = "/otb/lib/otb/applications"
    text = run(
        "/otb/bin/otbApplicationLauncherCommandLine",
        "EdgeExtraction",
        apps,
        "-help",
        env=dict(
            os.environ, LD_LIBRARY_PATH="/otb/lib", PROJ_DATA="/otb/share/proj", OTB_APPLICATION_PATH=apps
        ),
        statuses=(1,),
    )
    assert "version 10.0.0" in text
    return next(line for line in text.splitlines() if "version 10.0.0" in line)


def seccomp():
    soname = ctypes.util.find_library("seccomp")
    if soname != "libseccomp.so.2":
        raise RuntimeError("Missing libseccomp.so.2 in the loader cache")
    lib = ctypes.CDLL(soname)
    if lib.seccomp_syscall_resolve_name(b"socket") < 0:
        raise RuntimeError("Cannot resolve socket syscall")
    return soname


def venv(name, imports):
    code = f"""import sys, json, importlib.metadata as m
import {imports}
assert sys.prefix == "/opt/venvs/{name}" and sys.prefix != sys.base_prefix
print(json.dumps({{d.metadata["Name"]:d.version for d in m.distributions()}}))"""
    return json.loads(run("/opt/venvs/" + name + "/bin/python3", "-IB", "-c", code))


check("fedora", lambda: Path("/etc/os-release").read_text().splitlines()[:5])
check("base", base)
check("Assimp", lambda: Path("/etc/gis-assimp.rpm").read_text().strip())
check("SFCGAL", sfcgal)
check("RTKLIB", rtk)
check("OTB", otb)
for cmd in (
    "proj",
    "qgis_process --version",
    "grass --config version",
    "pdal --version",
    "exiftool -ver",
    "assimp version",
    "whitebox_tools --version",
    "gama-local --version",
    "postgres --version",
    "psql --version",
):
    check(cmd, lambda: run(*cmd.split()).splitlines()[:15])
check(
    "PySheds",
    lambda: run(
        sys.executable,
        "-IB",
        "-c",
        "from pysheds.grid import Grid; import pysheds; Grid(); print(pysheds.__version__)",
    ),
)
check("libseccomp", seccomp)
for name, modules in [
    ("time-cube", "numpy, netCDF4, xarray, rasterio, pyproj"),
    ("stat-regression", "statsmodels.api, numpy, scipy, pandas, osgeo.gdal"),
    ("stat-pattern", "esda, libpysal, geopandas, scipy, sklearn"),
]:
    check(name, lambda: venv(name, modules))
print(json.dumps(dict(versions=results, errors=errors), indent=2))
sys.exit(bool(errors))
