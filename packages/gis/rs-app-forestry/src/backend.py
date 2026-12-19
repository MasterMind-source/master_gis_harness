"""Summarize one NEON canopy-height window and publish a native-grid threshold mask."""

from runpy import run_path

from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

TILE_SIZE = 1000
SOURCE_NODATA = -9999.0
MASK_NODATA = 255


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


def validate_source(gdal, dataset, reference, tile):
    transform = dataset.GetGeoTransform(can_return_null=True)
    srs = dataset.GetSpatialRef()
    require(
        (dataset.RasterXSize, dataset.RasterYSize) == (TILE_SIZE, TILE_SIZE)
        and dataset.GetGCPCount() == 0
        and not dataset.GetMetadata("RPC")
        and not dataset.GetMetadata("GEOLOCATION")
        and dataset.GetMetadataItem("AREA_OR_POINT") == "Area"
        and srs is not None
        and srs.IsSame(reference)
        and srs.GetDataAxisToSRSAxisMapping() == [1, 2]
        and transform == (tile["easting"], 1, 0, tile["northing"] + TILE_SIZE, 0, -1),
        "GRID_INVALID",
    )
    require(dataset.RasterCount == 1, "BAND_INVALID")
    band = dataset.GetRasterBand(1)
    require(
        band.DataType == gdal.GDT_Float64
        and band.GetNoDataValue() == SOURCE_NODATA
        and band.GetMaskFlags() == gdal.GMF_NODATA
        and band.GetScale() in (None, 1)
        and band.GetOffset() in (None, 0)
        and band.GetUnitType() in ("", "m", "metre", "meter"),
        "BAND_INVALID",
    )
    return band, transform


def publish_mask(gdal, np, reference, transform, mask, request):
    height, width = mask.shape
    path = "/output/canopy-mask.tif"
    driver = gdal.GetDriverByName("GTiff")
    metadata = {
        "AREA_OR_POINT": "Area",
        "SOURCE_PRODUCT": "NEON DP3.30015.001",
        "SOURCE_LICENSE": request["license"],
        "SOURCE_ATTRIBUTION": request["attribution"],
        "SOURCE_CAMPAIGN": request["campaign"],
        "METHOD": PROFILE["algorithm"],
        "THRESHOLD_CM": str(request["thresholdCm"]),
        "MASK_LEGEND": "0 below threshold; 1 at or above threshold; 255 source NoData",
    }
    with driver.Create(
        path, width, height, 1, gdal.GDT_Byte, options=["TILED=YES", "COMPRESS=DEFLATE", "BIGTIFF=NO"]
    ) as output:
        output.SetSpatialRef(reference)
        output.SetGeoTransform(transform)
        output.SetMetadata(metadata)
        band = output.GetRasterBand(1)
        band.SetNoDataValue(MASK_NODATA)
        require(band.WriteArray(mask) == gdal.CE_None, "OUTPUT_QC_FAILED")
    with gdal.OpenEx(path, gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"]) as reopened:
        band = reopened.GetRasterBand(1)
        require(
            reopened.GetFileList() == [path]
            and reopened.GetGeoTransform() == transform
            and reopened.GetSpatialRef().IsSame(reference)
            and all(reopened.GetMetadataItem(key) == value for key, value in metadata.items())
            and band.GetNoDataValue() == MASK_NODATA
            and band.GetMaskFlags() == gdal.GMF_NODATA
            and band.DataType == gdal.GDT_Byte
            and np.array_equal(band.ReadAsArray(), mask),
            "OUTPUT_QC_FAILED",
        )


def compute(gdal, np, osr, request):
    path = Path("/input/source.tif")
    with path.open("rb") as stream:
        require(stream.read(4) in (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+"), "INVALID_RASTER")
    x, y, width, height = (request["window"][key] for key in ("column", "row", "width", "height"))
    require(x + width <= TILE_SIZE and y + height <= TILE_SIZE, "WINDOW_OUTSIDE")
    reference = osr.SpatialReference()
    reference.ImportFromEPSG(request["epsg"])
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"])
    except RuntimeError as exc:
        raise Refusal("INVALID_RASTER") from exc
    with dataset:
        require(dataset.GetFileList() == [str(path)], "INVALID_RASTER")
        band, source = validate_source(gdal, dataset, reference, request["tile"])
        try:
            heights = band.ReadAsArray(x, y, width, height)
        except RuntimeError as exc:
            raise Refusal("INVALID_RASTER") from exc
    valid = heights != SOURCE_NODATA
    samples = heights[valid]
    count = samples.size
    require(count > 0, "NO_VALID_HEIGHT")
    require(np.isfinite(samples).all() and samples.min() >= 0 and samples.max() <= 150, "HEIGHT_INVALID")
    threshold = request["thresholdCm"] / 100
    exceeds = samples >= threshold
    at_or_above = int(np.count_nonzero(exceeds))
    mask = np.full(heights.shape, MASK_NODATA, dtype=np.uint8)
    mask[valid] = exceeds
    transform = (source[0] + x, 1, 0, source[3] - y, 0, -1)
    p50_index = (50 * count + 99) // 100 - 1
    p95_index = (95 * count + 99) // 100 - 1
    retained = np.partition(samples, (p50_index, p95_index))
    try:
        publish_mask(gdal, np, reference, transform, mask, request)
    except RuntimeError as exc:
        raise Refusal("OUTPUT_QC_FAILED") from exc
    return dict(
        status="ok",
        geotransform=transform,
        validPixels=count,
        atOrAbovePixels=at_or_above,
        minimumHeightMetres=float(samples.min()),
        maximumHeightMetres=float(samples.max()),
        meanHeightMetres=math.fsum(samples.tolist()) / count,
        p50HeightMetres=float(retained[p50_index]),
        p95HeightMetres=float(retained[p95_index]),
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
            request = json.loads(Path("/input/request.json").read_text())
            require(PROFILE.get("minThresholdCm", 200) <= request["thresholdCm"] <= PROFILE.get("maxThresholdCm", 10000),
                    "INVALID_PROFILE")
            result = compute(gdal, np, osr, request)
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
