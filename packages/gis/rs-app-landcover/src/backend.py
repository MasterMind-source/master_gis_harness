"""Harmonize approved WorldCover labels on their native grid and integrate pixel area."""

from runpy import run_path

from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

WGS84_A = 6378137.0
WGS84_F = 1 / 298.257223563
ECC_SQUARED = WGS84_F * (2 - WGS84_F)
ECC = math.sqrt(ECC_SQUARED)
TILE_SIZE = 36000
DEGREES_PER_PIXEL = 1 / 12000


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
    reference = osr.SpatialReference()
    reference.ImportFromEPSG(4326)
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return gdal, np, reference


def tile_origin(tile):
    south = int(tile[1:3]) * (-1 if tile[0] == "S" else 1)
    west = int(tile[4:]) * (-1 if tile[3] == "W" else 1)
    require(-90 <= south <= 87 and -180 <= west <= 177 and south % 3 == west % 3 == 0, "GRID_INVALID")
    return west, south + 3


def validate_source(gdal, dataset, reference, tile):
    expected = {
        "product_tile": tile,
        "product_type": "LandCover Map",
        "product_version": "V2.0.0",
        "algorithm_version": "V2.0.0",
        "product_crs": "EPSG:4326",
        "time_start": "2021-01-01T00:00:00Z",
        "time_end": "2021-12-31T23:59:59Z",
    }
    require(all(dataset.GetMetadataItem(key) == value for key, value in expected.items()), "PRODUCT_MISMATCH")
    transform = dataset.GetGeoTransform(can_return_null=True)
    srs = dataset.GetSpatialRef()
    west, north = tile_origin(tile)
    require(
        (dataset.RasterXSize, dataset.RasterYSize) == (TILE_SIZE, TILE_SIZE)
        and dataset.GetGCPCount() == 0
        and not dataset.GetMetadata("RPC")
        and not dataset.GetMetadata("GEOLOCATION")
        and dataset.GetMetadataItem("AREA_OR_POINT") == "Area"
        and srs is not None
        and srs.IsSame(reference)
        and srs.GetDataAxisToSRSAxisMapping() == [2, 1]
        and transform is not None
        and (transform[0], transform[2], transform[3], transform[4]) == (west, 0, north, 0)
        and abs(transform[1] - DEGREES_PER_PIXEL) < 1e-15
        and abs(transform[5] + DEGREES_PER_PIXEL) < 1e-15,
        "GRID_INVALID",
    )
    require(dataset.RasterCount == 1, "BAND_INVALID")
    band = dataset.GetRasterBand(1)
    require(
        band.DataType == gdal.GDT_Byte
        and band.GetNoDataValue() == 0
        and band.GetMaskFlags() == gdal.GMF_NODATA
        and band.GetScale() in (None, 1)
        and band.GetOffset() in (None, 0)
        and not band.GetUnitType(),
        "BAND_INVALID",
    )
    return band, transform


def authalic_q(latitude):
    # Snyder, USGS PP 1395, equation (3-12).
    sin_lat = math.sin(math.radians(latitude))
    return (1 - ECC_SQUARED) * (sin_lat / (1 - ECC_SQUARED * sin_lat**2) + math.atanh(ECC * sin_lat) / ECC)


def row_areas(transform, height):
    q = [authalic_q(transform[3] + row * transform[5]) for row in range(height + 1)]
    factor = WGS84_A**2 * math.radians(transform[1]) / 2
    return [factor * (upper - lower) for upper, lower in zip(q[:-1], q[1:], strict=True)]


def publish_raster(gdal, np, reference, transform, mapped, request):
    height, width = mapped.shape
    path = "/output/landcover.tif"
    driver = gdal.GetDriverByName("GTiff")
    with driver.Create(
        path, width, height, 1, gdal.GDT_Byte, options=["TILED=YES", "COMPRESS=DEFLATE"]
    ) as output:
        output.SetSpatialRef(reference)
        output.SetGeoTransform(transform)
        output.SetMetadata(
            {
                "AREA_OR_POINT": "Area",
                "SOURCE_TILE": request["tile"],
                "SOURCE_PRODUCT": "ESA WorldCover 2021 V2.0.0",
                "SOURCE_LICENSE": "CC-BY-4.0",
                "SOURCE_ATTRIBUTION": "ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium",
                "LEGEND_ID": PROFILE["algorithm"],
                "LEGEND": json.dumps(LEGEND, separators=(",", ":")),
            }
        )
        band = output.GetRasterBand(1)
        band.SetNoDataValue(0)
        require(band.WriteArray(mapped) == gdal.CE_None, "OUTPUT_QC_FAILED")
    with gdal.OpenEx(path, gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"]) as reopened:
        band = reopened.GetRasterBand(1)
        require(
            reopened.GetFileList() == [path]
            and reopened.GetGeoTransform() == transform
            and reopened.GetSpatialRef().IsSame(reference)
            and reopened.GetMetadataItem("AREA_OR_POINT") == "Area"
            and reopened.GetMetadataItem("LEGEND_ID") == PROFILE["algorithm"]
            and reopened.GetMetadataItem("SOURCE_TILE") == request["tile"]
            and band.GetNoDataValue() == 0
            and band.GetMaskFlags() == gdal.GMF_NODATA
            and band.DataType == gdal.GDT_Byte
            and np.array_equal(band.ReadAsArray(), mapped),
            "OUTPUT_QC_FAILED",
        )


def compute(gdal, np, reference, request):
    path = Path("/input/source.tif")
    with path.open("rb") as stream:
        require(stream.read(4) in (b"II*\x00", b"MM\x00*"), "INVALID_RASTER")
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"])
    except RuntimeError as exc:
        raise Refusal("INVALID_RASTER") from exc
    x, y, width, height = (request["window"][key] for key in ("column", "row", "width", "height"))
    require(x + width <= TILE_SIZE and y + height <= TILE_SIZE, "WINDOW_OUTSIDE")
    with dataset:
        require(dataset.GetFileList() == [str(path)], "INVALID_RASTER")
        band, source = validate_source(gdal, dataset, reference, request["tile"])
        try:
            labels = band.ReadAsArray(x, y, width, height)
        except RuntimeError as exc:
            raise Refusal("INVALID_RASTER") from exc
    lookup = np.full(256, 255, dtype=np.uint8)
    lookup[0] = 0
    for item in LEGEND:
        lookup[item["sourceCodes"]] = item["id"]
    mapped = lookup[labels]
    require(not np.any(mapped == 255), "UNKNOWN_CLASS")
    require(np.any(mapped), "NO_CLASSIFIED_PIXELS")
    transform = (source[0] + x * source[1], source[1], 0, source[3] + y * source[5], 0, source[5])
    areas = row_areas(transform, height)
    require(all(math.isfinite(area) and area > 0 for area in areas), "OUTPUT_QC_FAILED")
    source_stats = {}
    for code in [0, *SOURCE_CODES]:
        row_counts = np.count_nonzero(labels == code, axis=1)
        source_stats[code] = dict(
            code=code,
            pixels=int(row_counts.sum()),
            areaSquareMetres=math.fsum(
                int(count) * area for count, area in zip(row_counts, areas, strict=True)
            ),
        )
    class_stats = [
        dict(
            **item,
            pixels=sum(source_stats[code]["pixels"] for code in item["sourceCodes"]),
            areaSquareMetres=math.fsum(
                source_stats[code]["areaSquareMetres"] for code in item["sourceCodes"]
            ),
        )
        for item in LEGEND
    ]
    try:
        publish_raster(gdal, np, reference, transform, mapped, request)
    except RuntimeError as exc:
        raise Refusal("OUTPUT_QC_FAILED") from exc
    return dict(
        status="ok",
        geotransform=transform,
        sourceStats=list(source_stats.values()),
        classStats=class_stats,
        windowAreaSquareMetres=math.fsum(areas) * width,
    )


def main():
    probe = sys.argv[1:] == ["--probe"]
    try:
        gdal, np, reference = backend()
        if probe:
            result = dict(
                status="ready",
                build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}",
            )
        else:
            result = compute(gdal, np, reference, json.loads(Path("/input/request.json").read_text()))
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
    LEGEND = PROFILE["legend"]
    SOURCE_CODES = sorted(code for item in LEGEND for code in item["sourceCodes"])

    main()
