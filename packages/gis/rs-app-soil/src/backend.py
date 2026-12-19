"""Combine the mean SoilGrids SOC concentrations over the standard topsoil depths."""

from runpy import run_path

from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

SOURCE_NODATA = -32768
OUTPUT_NODATA = -9999.0
SOILGRIDS_PROJ = "+proj=igh +lon_0=0 +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs"


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS["cpuSeconds"]),
        (resource.RLIMIT_FSIZE, LIMITS["maxRasterOutputBytes"]),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require(".".join(map(str, sys.version_info[:2])) == PROFILE["python"], "BACKEND_UNAVAILABLE")
    sys.path.append("/usr/lib64/python3.14/site-packages")
    from osgeo import gdal, osr
    import numpy as np

    gdal.UseExceptions()
    cache_bytes = LIMITS["gdalCacheBytes"]
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    proj = ".".join(
        map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro()))
    )
    driver = gdal.GetDriverByName("GTiff")
    require(
        driver is not None
        and driver.GetMetadataItem("DCAP_CREATE") == "YES"
        and gdal.VersionInfo("RELEASE_NAME") == PROFILE["gdal"]
        and proj == PROFILE["proj"]
        and np.__version__ == PROFILE["numpy"]
        and sha256(Path("/usr/share/proj/proj.db").read_bytes()).hexdigest() == PROFILE["projDatabaseSha256"],
        "BACKEND_UNAVAILABLE",
    )
    return gdal, np, osr


def read_window(gdal, path, window, declared_grid, previous_wkt):
    with path.open("rb") as stream:
        require(stream.read(4) in (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+"), "INVALID_RASTER")
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"])
    except RuntimeError as exc:
        raise Refusal("INVALID_RASTER") from exc
    x, y, width, height = (window[key] for key in ("column", "row", "width", "height"))
    with dataset:
        require(dataset.GetFileList() == [str(path)], "INVALID_RASTER")
        grid = dataset.GetGeoTransform(can_return_null=True)
        srs = dataset.GetSpatialRef()
        require(
            dataset.GetGCPCount() == 0
            and not dataset.GetMetadata("RPC")
            and not dataset.GetMetadata("GEOLOCATION")
            and dataset.GetMetadataItem("AREA_OR_POINT") in (None, "Area")
            and srs is not None
            and srs.ExportToProj4() == SOILGRIDS_PROJ
            and srs.GetDataAxisToSRSAxisMapping() == [1, 2]
            and grid is not None
            and (grid[1], grid[2], grid[4], grid[5]) == (250, 0, 0, -250)
            and math.isfinite(grid[0])
            and math.isfinite(grid[3])
            and abs(grid[0]) <= 21000000
            and abs(grid[3]) <= 9000000,
            "GRID_INVALID",
        )
        source_wkt = srs.ExportToWkt()
        require(
            (dataset.RasterXSize, dataset.RasterYSize) == (declared_grid["width"], declared_grid["height"])
            and (grid[0], grid[3]) == (declared_grid["easting"], declared_grid["northing"])
            and (previous_wkt is None or source_wkt == previous_wkt),
            "GRID_MISMATCH",
        )
        require(dataset.RasterCount == 1, "BAND_INVALID")
        band = dataset.GetRasterBand(1)
        require(
            band.DataType == gdal.GDT_Int16
            and band.GetNoDataValue() == SOURCE_NODATA
            and band.GetMaskFlags() == gdal.GMF_NODATA
            and band.GetScale() in (None, 1)
            and band.GetOffset() in (None, 0)
            and band.GetUnitType() in ("", "dg/kg"),
            "BAND_INVALID",
        )
        try:
            values = band.ReadAsArray(x, y, width, height)
        except RuntimeError as exc:
            raise Refusal("INVALID_RASTER") from exc
        return values, grid, source_wkt


def publish(gdal, np, reference, transform, data, request):
    height, width = data.shape
    path = "/output/soc_0-30cm_mean.tif"
    metadata = {
        "AREA_OR_POINT": "Area",
        "SOURCE_PRODUCT": "SoilGrids250m v2.0.0",
        "SOURCE_LICENSE": "CC-BY-4.0",
        "SOURCE_ATTRIBUTION": request["attribution"],
        "SOURCE_TILE": request["tile"],
        "METHOD": PROFILE["algorithm"],
        "SOIL_PROPERTY": "soil organic carbon concentration",
        "DEPTH_RANGE_CM": "0-30",
        "SUPPORT_RULE": "all_three_depth_intervals_required",
    }
    driver = gdal.GetDriverByName("GTiff")
    with driver.Create(
        path, width, height, 1, gdal.GDT_Float32, options=["TILED=YES", "COMPRESS=DEFLATE", "BIGTIFF=NO"]
    ) as output:
        output.SetSpatialRef(reference)
        output.SetGeoTransform(transform)
        output.SetMetadata(metadata)
        band = output.GetRasterBand(1)
        band.SetNoDataValue(OUTPUT_NODATA)
        band.SetUnitType("g/kg")
        require(band.WriteArray(data) == gdal.CE_None, "OUTPUT_QC_FAILED")
    with gdal.OpenEx(path, gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"]) as reopened:
        band = reopened.GetRasterBand(1)
        reopened_crs = reopened.GetSpatialRef()
        require(
            reopened.GetFileList() == [path]
            and reopened.GetGeoTransform() == transform
            and reopened_crs is not None
            and reopened_crs.ExportToProj4() == SOILGRIDS_PROJ
            and reopened_crs.GetDataAxisToSRSAxisMapping() == [1, 2]
            and all(reopened.GetMetadataItem(key) == value for key, value in metadata.items())
            and band.GetNoDataValue() == OUTPUT_NODATA
            and band.GetMaskFlags() == gdal.GMF_NODATA
            and band.GetUnitType() == "g/kg"
            and band.DataType == gdal.GDT_Float32
            and np.array_equal(band.ReadAsArray(), data),
            "OUTPUT_QC_FAILED",
        )


def compute(gdal, np, osr, request):
    x, y, width, height = (request["window"][key] for key in ("column", "row", "width", "height"))
    declared_grid = request["grid"]
    require(x + width <= declared_grid["width"] and y + height <= declared_grid["height"], "WINDOW_OUTSIDE")
    grids, source, source_wkt = [], None, None
    for index in range(len(PROFILE["layers"])):
        values, source, source_wkt = read_window(
            gdal, Path(f"/input/layer-{index}.tif"), request["window"], declared_grid, source_wkt
        )
        grids.append(values)
    stack = np.stack(grids)
    valid = stack != SOURCE_NODATA
    require(np.all((stack[valid] >= 0) & (stack[valid] <= 10000)), "VALUE_INVALID")
    supports = np.count_nonzero(valid, axis=0)
    complete = supports == 3
    require(np.any(complete), "NO_COMPLETE_PROFILE")
    weights = np.array([layer["thicknessCm"] for layer in PROFILE["layers"]], dtype=np.int32)
    sums = weights @ stack[:, complete].astype(np.int32)
    converted = (sums / (weights.sum() * 10)).astype(np.float32)
    data = np.full((height, width), OUTPUT_NODATA, dtype=np.float32)
    data[complete] = converted
    transform = (source[0] + 250 * x, 250, 0, source[3] - 250 * y, 0, -250)
    output_crs = osr.SpatialReference()
    output_crs.ImportFromWkt(source_wkt)
    output_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    try:
        publish(gdal, np, output_crs, transform, data, request)
    except RuntimeError as exc:
        raise Refusal("OUTPUT_QC_FAILED") from exc
    return dict(
        status="ok",
        geotransform=transform,
        sourceWkt=source_wkt,
        supportCounts=np.bincount(supports.ravel(), minlength=4).tolist(),
        layerValidPixels=np.count_nonzero(valid, axis=(1, 2)).tolist(),
        minimumGramsPerKg=float(converted.min()),
        maximumGramsPerKg=float(converted.max()),
        meanGramsPerKg=math.fsum(converted.tolist()) / converted.size,
    )


def main():
    probe = sys.argv[1:] == ["--probe"]
    try:
        gdal, np, osr = backend()
        if probe:
            result = dict(
                status="ready",
                build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}",
            )
        else:
            result = compute(gdal, np, osr, json.loads(Path("/input/request.json").read_text()))
    except Refusal as exc:
        result = dict(status="error", code=str(exc))
    except Exception:
        result = dict(status="error", code="BACKEND_UNAVAILABLE" if probe else "BACKEND_FAILED")
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE["limits"]

    main()
