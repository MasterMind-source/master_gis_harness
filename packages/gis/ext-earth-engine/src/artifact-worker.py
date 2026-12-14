"""Read a staged GeoTIFF or commit an already verified two-file export."""
import ctypes
import errno
import hashlib
import json
import math
import os
import re
import resource
import stat
import sys


DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def require(condition):
    if not condition:
        raise ValueError("artifact contract failed")


def identity(fd):
    info = os.fstat(fd)
    require(info.st_uid == os.getuid() and not info.st_mode & 0o022)
    return {"dev": str(info.st_dev), "ino": str(info.st_ino)}


def raster_qc(root, job):
    resource.setrlimit(resource.RLIMIT_AS, (1024 ** 3, 1024 ** 3))
    from osgeo import gdal, osr
    import numpy as np

    gdal.UseExceptions()
    gdal.SetCacheMax(32 * 1024 ** 2)
    require(identity(root) == job["stage"])
    src = os.stat("export.tif", dir_fd=root, follow_symlinks=False)
    require(stat.S_ISREG(src.st_mode) and src.st_nlink == 1 and src.st_size == job["size"])
    version = gdal.VersionInfo("RELEASE_NAME")
    require(version == job["version"])
    dataset = gdal.OpenEx("/work/export.tif", gdal.OF_RASTER | gdal.OF_READONLY,
                          allowed_drivers=["GTiff"], open_options=["GEOREF_SOURCES=INTERNAL"])
    require(dataset.GetFileList() == ["/work/export.tif"])
    width, height = dataset.RasterXSize, dataset.RasterYSize
    require(width == job["width"] and height == job["height"] and width * height <= 4_000_000)
    require(dataset.RasterCount == len(job["bands"]))
    affine = dataset.GetGeoTransform(can_return_null=True)
    require(affine is not None and list(affine) == job["affine"])
    require(dataset.GetMetadataItem("AREA_OR_POINT") == "Area")

    crs = dataset.GetSpatialRef()
    expected = osr.SpatialReference()
    expected.ImportFromEPSG(4326)
    expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(crs is not None and crs.IsSame(expected) == 1 and crs.GetDataAxisToSRSAxisMapping() == [2, 1])

    bands = [check_band(dataset.GetRasterBand(index), spec, width, height, gdal, np)
             for index, spec in enumerate(job["bands"], 1)]
    proj = (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())
    return {"status": "PASS", "gdalVersion": version, "projVersion": ".".join(map(str, proj)),
            "crs": "EPSG:4326", "wkt": crs.ExportToWkt(), "axisMapping": [2, 1], "pixelInterpretation": "Area",
            "affine": affine, "width": width, "height": height, "bands": bands}


def check_band(band, expected, width, height, gdal, np):
    dtype = gdal.GetDataTypeName(band.DataType)
    require(dtype == expected["dataType"] and band.GetDescription() == expected["name"])
    unit = band.GetUnitType()
    require(unit == expected["unit"])
    scale, offset = band.GetScale(), band.GetOffset()
    scale = 1 if scale is None else scale
    offset = 0 if offset is None else offset
    require(math.isfinite(scale) and scale == expected["scale"] and math.isfinite(offset) and offset == expected["offset"])
    expected_mask = expected["validity"]["mode"]
    nodata, flags = band.GetNoDataValue(), band.GetMaskFlags()
    if expected_mask == "nodata":
        require(nodata is not None and math.isfinite(nodata) and nodata == expected["validity"]["value"])
        require(flags == gdal.GMF_NODATA)
    else:
        require(nodata is None and flags == gdal.GMF_PER_DATASET)
    maskband = band.GetMaskBand()
    # Bound each raster and mask window independently of the input TIFF's strips and tiles.
    valid = 0
    for y in range(0, height, 256):
        rows = min(256, height - y)
        for x in range(0, width, 256):
            cols = min(256, width - x)
            values = band.ReadAsArray(x, y, cols, rows)
            mask = maskband.ReadAsArray(x, y, cols, rows)
            require(values.shape == mask.shape == (rows, cols))
            require(np.all((mask == 0) | (mask == 255)))
            keep = mask == 255
            if nodata is not None:
                with np.errstate(over="raise", invalid="raise"):
                    stored_nodata = np.array(nodata).astype(values.dtype).item()
                require(stored_nodata == nodata and np.array_equal(keep, values != stored_nodata))
            require(np.all(np.isfinite(values[keep])))
            valid += int(np.count_nonzero(keep))
    return {"name": expected["name"], "dataType": dtype, "unit": unit, "scale": scale, "offset": offset,
            "nodata": nodata, "mask": expected_mask, "validPixels": valid, "invalidPixels": width * height - valid,
            "validFraction": valid / (width * height)}


def verify_file(directory, path, size, sha256):
    with os.fdopen(os.open(path, FILE, dir_fd=directory), "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == size)
        remaining = size
        digest = hashlib.sha256()
        while remaining:
            data = handle.read(min(64 * 1024, remaining))
            require(data)
            digest.update(data)
            remaining -= len(data)
        require(not handle.read(1) and digest.hexdigest() == sha256)
        os.fsync(handle.fileno())


def publish(root, job):
    stage_name, output = job["stageName"], job["output"]
    require(re.fullmatch(r"\.ee-[A-Za-z0-9]{6}", stage_name))
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", output))
    if identity(root) != job["parent"]:
        return "PATH_DENIED"
    stage = os.open(stage_name, DIRECTORY, dir_fd=root)
    try:
        if identity(stage) != job["stage"]:
            return "PATH_DENIED"
        require(set(os.listdir(stage)) == {"export.tif", "receipt.json"})
        verify_file(stage, "export.tif", job["size"], job["sha256"])
        verify_file(stage, "receipt.json", job["receiptSize"], job["receiptSha256"])
        os.fsync(stage)

        # RENAME_NOREPLACE is the only commit point. Filesystems lacking it fail closed.
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        rename.restype = ctypes.c_int
        src = os.stat(stage_name, dir_fd=root, follow_symlinks=False)
        if (str(src.st_dev), str(src.st_ino)) != (job["stage"]["dev"], job["stage"]["ino"]):
            return "PATH_DENIED"
        if rename(root, os.fsencode(stage_name), root, os.fsencode(output), 1) != 0:
            if ctypes.get_errno() == errno.EEXIST:
                return "OUTPUT_EXISTS"
            # renameat2 reported failure, so this worker did not publish.
            return "IO_FAILED"
        os.fsync(root)
        return "PUBLISHED"
    finally:
        os.close(stage)


def main():
    raw = sys.stdin.buffer.read(16385)
    require(len(raw) <= 16384)
    job = json.loads(raw)
    root = os.open("/work", DIRECTORY)
    try:
        response = raster_qc(root, job) if sys.argv[1] == "qc" else publish(root, job)
        print(json.dumps(response, allow_nan=False, separators=(",", ":")))
    finally:
        os.close(root)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
