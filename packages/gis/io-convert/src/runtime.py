"""Inspect the actual system runtime; never infer redistribution approval from installation."""
from __future__ import annotations
import argparse
import sqlite3
import ctypes
import tempfile
import hashlib
import json
import os
from pathlib import Path
import platform
import sys

# Measure and load the same driver and BLAS configuration inside and outside Bubblewrap.
os.environ.update(GDAL_CONFIG_FILE="/dev/null", GDAL_DRIVER_PATH="disable", GDAL_PYTHON_DRIVER_PATH="disable",
                  GDAL_SKIP="VRT", PROJ_NETWORK="OFF")
netlib = Path("/usr/lib64/flexiblas/libflexiblas_netlib.so")
if netlib.is_file():
    os.environ["FLEXIBLAS"] = str(netlib)

from osgeo import gdal, ogr, osr, gdal_array
import numpy

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()


def file_record(path):
    """Return the immutable content identity of one runtime component."""
    path = Path(path).resolve(strict=True)
    h = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1048576):
            h.update(chunk)
    return {"path": str(path), "sha256": h.hexdigest(), "sizeBytes": path.stat().st_size}


def driver_records():
    """Enumerate the actual registry and fixed-profile read/write capabilities."""
    result = []
    for index in range(gdal.GetDriverCount()):
        driver = gdal.GetDriver(index)
        result.append({"name": driver.ShortName, "open": driver.GetMetadataItem("DCAP_OPEN") == "YES", "create": driver.GetMetadataItem("DCAP_CREATE") == "YES", "createCopy": driver.GetMetadataItem("DCAP_CREATECOPY") == "YES"})
    return sorted(result, key=lambda item: item["name"])


def components():
    """Collect loaded native libraries, osgeo Python modules and the fixed PROJ database."""
    # Exercise the same library families used by the profiles before reading maps.
    ref = osr.SpatialReference(); ref.ImportFromEPSG(4326)
    geometry = ogr.CreateGeometryFromWkt("POINT (0 0)"); geometry.IsValid()
    import osgeo
    files = {str(Path(sys.executable).resolve())}
    files.update(str(p) for p in Path("/usr/share/proj").rglob("*") if p.is_file())
    files.update(str(p) for p in Path(osgeo.__file__).parent.glob("*.py"))
    files.update(str(p) for p in Path(osgeo.__file__).parent.glob("*.so"))
    for line in Path("/proc/self/maps").read_text().splitlines():
        path = line.split(maxsplit=5)[-1]
        if path.startswith("/") and ".so" in path and Path(path).is_file():
            files.add(path)
    return [file_record(path) for path in sorted(files)]


def inventory(include_licenses=False):
    """Return measured deployment identity with explicitly unapproved licence status."""
    osr.SetPROJSearchPaths(["/usr/share/proj"])
    result = {"schemaVersion": "1", "platform": {"system": platform.system(), "machine": platform.machine(), "python": platform.python_version(), "osRelease": Path("/etc/os-release").read_text()}, "gdalVersion": gdal.VersionInfo("RELEASE_NAME"), "projVersion": ".".join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)), "geosVersion": ".".join(str(f()) for f in (ogr.GetGEOSVersionMajor, ogr.GetGEOSVersionMinor, ogr.GetGEOSVersionMicro)), "files": components(), "drivers": driver_records(), "projData": "/usr/share/proj", "licenseReview": "UNVERIFIED", "distributionReady": False}
    if include_licenses:
        packages = {}
        import rpm
        database = rpm.TransactionSet()
        for record in result['files']:
            owners = list(database.dbMatch('basenames', record['path']))
            if not owners:
                packages[record['path']] = {'status': 'UNOWNED', 'files': []}
                continue
            for header in owners:
                nevra, license_id, url = (header.sprintf('%{NEVRA}'), header['license'], header['url'] or '')
                if nevra in packages:
                    continue
                license_paths = [f.name for f in rpm.files(header) if f.fflags & rpm.RPMFILE_LICENSE]
                packages[nevra] = {'declaredLicense': license_id, 'upstream': url, 'licenseFiles': [file_record(path) for path in license_paths if Path(path).is_file()], 'sourceRpm': header['sourcerpm']}
        result["systemPackages"] = packages
    return result


def verify(manifest):
    """Reject drift in pinned files/driver registry; approval remains an independent gate."""
    if manifest.get("schemaVersion") != "1" or manifest.get("gdalVersion") != gdal.VersionInfo("RELEASE_NAME") or manifest.get("projData") != "/usr/share/proj":
        raise ValueError("Runtime manifest version/resource mismatch")
    if manifest["drivers"] != driver_records():
        raise ValueError("Runtime driver registry drift")
    current = {r["path"]: r for r in components()}
    pinned = {r["path"]: r for r in manifest["files"]}
    if current != pinned:
        raise ValueError("Runtime component identity drift")
    osr.SetPROJSearchPaths([manifest["projData"]])
    return hashlib.sha256(json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def main():
    """Write a measured manifest or verify an existing one under the configured interpreter."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    parser.add_argument("--verify")
    args = parser.parse_args()
    if args.verify:
        print(verify(json.loads(Path(args.verify).read_text())))
    elif args.output:
        target = Path(args.output)
        with target.open("x") as stream:
            data = inventory(True)
            json.dump(data, stream, indent=2); stream.write("\n")
        bundle = target.parent / (target.stem + "-licenses")
        bundle.mkdir(mode=0o700, exist_ok=True)
        for package in data["systemPackages"].values():
            for record in package.get("licenseFiles", []):
                destination = bundle / record["sha256"]
                if not destination.exists(): destination.write_bytes(Path(record["path"]).read_bytes())
        print(target)
    else:
        parser.error("--output or --verify is required")


if __name__ == "__main__": main()
