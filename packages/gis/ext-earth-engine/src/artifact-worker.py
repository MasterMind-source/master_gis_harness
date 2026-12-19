"""Read an isolated export and report GeoTIFF quality checks."""
import json
import math
import os
import resource
import stat
import sys


DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require(condition):
    if not condition:
        raise ValueError("artifact contract failed")



def raster_qc(root, job):
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 1024 ** 3
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    from osgeo import gdal, osr
    import numpy as np

    gdal.UseExceptions()
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    src = os.stat("export.tif", dir_fd=root, follow_symlinks=False)
    require(stat.S_ISREG(src.st_mode) and src.st_nlink == 1 and src.st_size == job["size"])
    version = gdal.VersionInfo("RELEASE_NAME")
    require(version == job["version"])
    dataset = gdal.OpenEx("/input/export.tif", gdal.OF_RASTER | gdal.OF_READONLY,
                          allowed_drivers=["GTiff"], open_options=["GEOREF_SOURCES=INTERNAL"])
    require(dataset.GetFileList() == ["/input/export.tif"])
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




def main():
    raw = sys.stdin.buffer.read(16385)
    require(len(raw) <= 16384)
    job = json.loads(raw)
    root = os.open("/input", DIRECTORY)
    try:
        response = raster_qc(root, job)
        print(json.dumps(response, allow_nan=False, separators=(",", ":")))
    finally:
        os.close(root)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
