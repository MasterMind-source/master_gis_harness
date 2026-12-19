"""Convert native-grid Sentinel-1 RTC gamma-zero power to decibels."""
from contextlib import ExitStack
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
        (resource.RLIMIT_FSIZE, LIMITS['maxRasterOutputBytes']),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require('.'.join(map(str, sys.version_info[:2])) == PROFILE['python'], 'BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    require(gdal.VersionInfo('RELEASE_NAME') == PROFILE['gdal'] and proj == PROFILE['proj']
            and np.__version__ == PROFILE['numpy']
            and sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() == PROFILE['projDatabaseSha256']
            and gdal.GetDriverByName('GTiff') is not None, 'BACKEND_UNAVAILABLE')
    return gdal, osr, np


def open_grid(gdal, osr, path, stack):
    with path.open('rb') as stream:
        require(stream.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        raster = stack.enter_context(gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY,
                                                  allowed_drivers=['GTiff']))
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(raster.GetFileList() == [str(path)] and not raster.GetSubDatasets(), 'INVALID_RASTER')
    width, height = raster.RasterXSize, raster.RasterYSize
    require(0 < width <= LIMITS['maxSourceDimension'] and 0 < height <= LIMITS['maxSourceDimension']
            and width * height <= LIMITS['maxSourcePixels'], 'BUDGET_EXCEEDED')
    transform = raster.GetGeoTransform(can_return_null=True)
    crs = raster.GetSpatialRef()
    require(transform is not None and all(map(math.isfinite, transform))
            and abs(transform[0]) <= 1e9 and abs(transform[3]) <= 1e9
            and transform[1] == 30 and transform[5] == -30 and transform[2] == transform[4] == 0
            and raster.GetMetadataItem('AREA_OR_POINT') == 'Area' and raster.GetGCPCount() == 0
            and not raster.GetMetadata('RPC') and not raster.GetMetadata('GEOLOCATION')
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return raster, crs, (width, height), transform, wkt


def check_source_metadata(raster, request, settings):
    expected = {
        'PRODUCT_TYPE': 'RTC-S1', 'PRODUCT_LEVEL': 'L2', 'PRODUCT_VERSION': '1.0',
        'PLATFORM': settings['platform'], 'BURST_ID': request['burst'],
        'ZERO_DOPPLER_START_TIME': request['acquired'],
        'PROCESSING_INFORMATION_OUTPUT_BACKSCATTER_NORMALIZATION_CONVENTION': settings['quantity'],
        'PROCESSING_INFORMATION_OUTPUT_BACKSCATTER_EXPRESSION_CONVENTION': 'linear backscatter intensity',
    }
    require(all(raster.GetMetadataItem(key) == value for key, value in expected.items()), 'PRODUCT_MISMATCH')
    lo, hi = settings['minIncidenceDegrees'], settings['maxIncidenceDegrees']
    if (lo, hi) != (0, 90):
        try:
            angle = float(raster.GetMetadataItem('INCIDENCE_ANGLE'))
        except (TypeError, ValueError) as error:
            raise Refusal('PRODUCT_MISMATCH') from error
        require(lo <= angle <= hi, 'PRODUCT_MISMATCH')


def normalized(band):
    return band.GetScale() in (None, 1) and band.GetOffset() in (None, 0)


def boxcar(np, power, keep, radius):
    if radius == 0:
        return power[keep].astype(np.float64)
    height, width = power.shape
    padded = np.pad(np.where(keep, power, 0).astype(np.float64), radius)
    valid = np.pad(keep, radius)
    total = np.zeros(power.shape, dtype=np.float64)
    count = np.zeros(power.shape, dtype=np.uint8)
    for y in range(2 * radius + 1):
        for x in range(2 * radius + 1):
            total += padded[y:y+height, x:x+width]
            count += valid[y:y+height, x:x+width]
    return total[keep] / count[keep]


def convert(gdal, np, power_band, mask_band, window, settings):
    nodata = power_band.GetNoDataValue()
    require(power_band.DataType == gdal.GDT_Float32 and normalized(power_band)
            and power_band.GetDescription() == f'RTC-S1 {settings["polarization"]} Backscatter'
            and power_band.GetUnitType() in ('', '1')
            and (nodata is None or math.isnan(nodata) or math.isfinite(nodata) and nodata <= 0)
            and power_band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_PER_DATASET, gdal.GMF_NODATA),
            'BAND_INVALID')
    require(mask_band.DataType == gdal.GDT_Byte and normalized(mask_band)
            and mask_band.GetDescription() == 'Mask Layer' and mask_band.GetUnitType() in ('', '1')
            and mask_band.GetNoDataValue() == 255 and mask_band.GetMaskFlags() == gdal.GMF_NODATA,
            'MASK_INVALID')
    try:
        power = power_band.ReadAsArray(*window)
        flags = mask_band.ReadAsArray(*window)
        source_clear = power_band.GetMaskBand().ReadAsArray(*window) != 0
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(np.isin(flags, (0, 1, 2, 3, 255)).all(), 'MASK_VALUE_INVALID')
    clear = flags == 0
    usable = np.isfinite(power) & source_clear
    if nodata is not None and math.isfinite(nodata):
        usable &= power != nodata
    positive = power > 0
    keep = clear & usable & positive
    selected = boxcar(np, power, keep, settings['speckleRadius'])
    require(selected.size > 0, 'NO_VALID_PIXELS')
    result = np.full(power.shape, np.nan, dtype=np.float32)
    result[keep] = 10 * np.log10(selected)
    counts = dict(valid=int(selected.size), shadow=int(np.count_nonzero(flags == 1)),
                  layover=int(np.count_nonzero(flags == 2)), layoverAndShadow=int(np.count_nonzero(flags == 3)),
                  outside=int(np.count_nonzero(flags == 255)), sourceInvalid=int(np.count_nonzero(clear & ~usable)),
                  nonPositive=int(np.count_nonzero(clear & usable & ~positive)))
    return result, counts, (float(result[keep].min()), float(result[keep].max()))


def compute(gdal, osr, np, request, settings):
    x, y, width, height = (request['window'][name] for name in ('column', 'row', 'width', 'height'))
    require(settings['minIncidenceDegrees'] <= settings['maxIncidenceDegrees'], 'INVALID_PROFILE')
    require(request['polarization'] == settings['polarization'] and request['platform'] == settings['platform'], 'PRODUCT_MISMATCH')
    path = Path('/output') / (settings['quantity'] + '-db.tif')
    description = f'{settings["quantity"].capitalize()} {settings["polarization"]} Backscatter'
    with ExitStack() as stack:
        power, crs, size, transform, wkt = open_grid(gdal, osr, Path('/input/power.tif'), stack)
        mask, mask_crs, mask_size, mask_transform, _ = open_grid(gdal, osr, Path('/input/mask.tif'), stack)
        require(size == mask_size and transform == mask_transform and crs.IsSame(mask_crs), 'GRID_MISMATCH')
        require(x + width <= size[0] and y + height <= size[1], 'WINDOW_OUTSIDE')
        require(power.RasterCount == mask.RasterCount == 1, 'BAND_INVALID')
        check_source_metadata(power, request, settings)
        check_source_metadata(mask, request, settings)
        values, counts, (minimum, maximum) = convert(gdal, np, power.GetRasterBand(1),
                                                     mask.GetRasterBand(1), (x, y, width, height), settings)
    output_transform = (transform[0] + 30*x, 30, 0, transform[3] - 30*y, 0, -30)
    with gdal.GetDriverByName('GTiff').Create(str(path), width, height, 1, gdal.GDT_Float32,
                                            options=['COMPRESS=DEFLATE', 'PREDICTOR=3']) as output:
        output.SetSpatialRef(crs)
        output.SetGeoTransform(output_transform)
        output.SetMetadataItem('AREA_OR_POINT', 'Area')
        band = output.GetRasterBand(1)
        band.SetDescription(description)
        band.SetUnitType('dB')
        band.SetNoDataValue(float('nan'))
        band.WriteArray(values)
        del band
    with ExitStack() as stack:
        output, out_crs, out_size, out_transform, _ = open_grid(gdal, osr, path, stack)
        band = output.GetRasterBand(1)
        require(out_size == (width, height) and out_transform == output_transform and out_crs.IsSame(crs)
                and output.RasterCount == 1 and band.DataType == gdal.GDT_Float32
                and band.GetDescription() == description and band.GetUnitType() == 'dB'
                and math.isnan(band.GetNoDataValue()) and np.array_equal(band.ReadAsArray(), values, equal_nan=True),
                'OUTPUT_QC_FAILED')
    return dict(status='ok', dimensions=[width, height], sourceDimensions=size, crsWkt=wkt,
                geotransform=output_transform, pixelRegistration='Area', counts=counts,
                minDb=minimum, maxDb=maximum)


def main():
    probe = sys.argv[1:] == ['--probe']
    try:
        gdal, osr, np = backend()
        if probe:
            result = dict(status='ready', build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}")
        else:
            result = compute(gdal, osr, np, json.loads(Path('/input/request.json').read_text()), select_profile())
    except (Refusal, ProfileRefusal) as exc:
        result = dict(status='error', code=str(exc))
    except Exception:
        result = dict(status='error', code='BACKEND_UNAVAILABLE' if probe else 'BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
