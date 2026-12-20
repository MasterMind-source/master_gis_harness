"""Summarize quality-filtered physical NDVI by acquisition time."""
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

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
    require(sys.version_info[:2] == (3, 14), 'BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    version = gdal.VersionInfo('RELEASE_NAME')
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    db = Path('/usr/share/proj/proj.db')
    require(version == PROFILE['gdal'] and proj == PROFILE['proj'] and np.__version__ == PROFILE['numpy']
            and sha256(db.read_bytes()).hexdigest() == PROFILE['projDatabaseSha256'], 'BACKEND_UNAVAILABLE')
    require(gdal.GetDriverByName('GTiff') is not None,
            'BACKEND_UNAVAILABLE')
    return gdal, osr, np



def open_grid(gdal, osr, path):
    with path.open('rb') as file:
        require(file.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(dataset.GetFileList() == [str(path)] and not dataset.GetSubDatasets(), 'INVALID_RASTER')
    width, height = dataset.RasterXSize, dataset.RasterYSize
    require(0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
            and width * height <= LIMITS['maxPixels'], 'BUDGET_EXCEEDED')
    transform = dataset.GetGeoTransform(can_return_null=True)
    crs = dataset.GetSpatialRef()
    registration = dataset.GetMetadataItem('AREA_OR_POINT')
    require(transform is not None and all(map(math.isfinite, transform))
            and math.isfinite(transform[0] + width * transform[1])
            and math.isfinite(transform[3] + height * transform[5])
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0
            and registration in ('Area', 'Point') and dataset.GetGCPCount() == 0
            and not dataset.GetMetadata('RPC') and not dataset.GetMetadata('GEOLOCATION')
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return dataset, crs, dict(dimensions=[width,height], geotransform=transform, pixelRegistration=registration, crsWkt=wkt)


STRIPE_HEIGHT = 128
GRID_KEYS = ('dimensions', 'geotransform', 'pixelRegistration')
OUTPUTS = (
    ('count.tif', 'valid_observation_count', 'count', False),
    ('median.tif', 'median_ndvi', '1', True),
    ('slope.tif', 'ndvi_ols_slope', '1/year', True),
)


def same_grid(crs, grid, other_crs, other):
    return crs.IsSame(other_crs) and all(grid[key] == other[key] for key in GRID_KEYS)


def inputs(gdal, osr, stack, n):
    pairs = []
    for index in range(n):
        for role in ('ndvi', 'mask'):
            dataset, projection, actual = open_grid(gdal, osr, Path(f'/input/{index}-{role}.tif'))
            stack.enter_context(dataset)
            if index == 0 and role == 'ndvi':
                crs, grid = projection, actual
            require(same_grid(crs, grid, projection, actual), 'GRID_MISMATCH')
            if role == 'ndvi':
                require(dataset.RasterCount == 1, 'BAND_INVALID')
                ndvi = dataset.GetRasterBand(1)
                require(ndvi.DataType == gdal.GDT_Float32 and ndvi.GetUnitType() == '1'
                        and not math.isinf(ndvi.GetNoDataValue() or 0)
                        and ndvi.GetScale() in (None, 1) and ndvi.GetOffset() in (None, 0)
                        and ndvi.GetMaskFlags() in (0, gdal.GMF_ALL_VALID, gdal.GMF_PER_DATASET, gdal.GMF_NODATA),
                        'BAND_INVALID')
            else:
                require(dataset.RasterCount == 1, 'MASK_SCHEMA_INVALID')
                mask = dataset.GetRasterBand(1)
                marker = mask.GetNoDataValue()
                require(mask.DataType == gdal.GDT_Byte and marker in (None, 255)
                        and mask.GetMaskFlags() == (gdal.GMF_ALL_VALID if marker is None else gdal.GMF_NODATA)
                        and mask.GetScale() in (None, 1) and mask.GetOffset() in (None, 0)
                        and mask.GetColorInterpretation() not in (gdal.GCI_AlphaBand, gdal.GCI_PaletteIndex),
                        'MASK_SCHEMA_INVALID')
                pairs.append((ndvi, mask))
    return pairs, crs, grid


def ndvi_rows(gdal, np, band, window):
    values = band.ReadAsArray(*window).astype(np.float64)
    valid = np.isfinite(values)
    marker = band.GetNoDataValue()
    if marker is not None and math.isfinite(marker):
        valid &= values != marker
    if band.GetMaskFlags() in (0, gdal.GMF_PER_DATASET):
        valid &= band.GetMaskBand().ReadAsArray(*window) != 0
    return values, valid


def summarize_rows(gdal, np, pairs, window, times, minimum, seconds_per_year):
    observations, eligible, tallies = [], [], []
    for ndvi, mask in pairs:
        values, valid = ndvi_rows(gdal, np, ndvi, window)
        qa = mask.ReadAsArray(*window)
        require(np.all((qa == 0) | (qa == 1) | (qa == 255)), 'MASK_VALUE_INVALID')
        included = qa == 1
        use = included & valid
        require(np.all(abs(values[use]) <= 1), 'NDVI_VALUE_INVALID')
        observations.append(np.where(use, values, 0))
        eligible.append(use)
        tallies.append(dict(valid=int(np.count_nonzero(use)), maskExcluded=int(np.count_nonzero(qa == 0)),
                            maskUnknown=int(np.count_nonzero(qa == 255)), invalidInput=int(np.count_nonzero(included & ~valid))))
    values, use = np.stack(observations), np.stack(eligible)
    count = use.sum(axis=0, dtype=np.uint8)
    fitted = count >= minimum
    sorted_values = np.sort(np.where(use, values, np.inf), axis=0)
    lower = np.maximum(count.astype(np.int16) - 1, 0) // 2
    upper = count // 2
    median = (np.take_along_axis(sorted_values, lower[None, ...], axis=0)[0]
              + np.take_along_axis(sorted_values, upper[None, ...], axis=0)[0]) / 2
    safe_count = np.maximum(count, 1)
    # Center actual observation times before taking the mean of a sparse pixel.
    first_time = times[:, 0, 0][use.argmax(axis=0)]
    elapsed = np.where(use, times - first_time, 0)
    time_mean = elapsed.sum(axis=0) / safe_count
    value_mean = values.sum(axis=0) / safe_count
    centered = np.where(use, elapsed - time_mean, 0)
    denominator = (centered ** 2).sum(axis=0)
    numerator = (centered * (values - value_mean)).sum(axis=0)
    require(np.all(denominator[fitted] > 0), 'OUTPUT_QC_FAILED')
    slope = np.full(count.shape, np.nan, dtype=np.float64)
    np.divide(numerator * seconds_per_year, denominator, out=slope, where=fitted)
    return (count, np.where(fitted, median, np.nan).astype(np.float32), slope.astype(np.float32)), tallies


def output_bands(gdal, stack, crs, grid):
    width, height = grid['dimensions']
    options = ['TILED=YES', 'COMPRESS=DEFLATE', 'NUM_THREADS=1', 'BIGTIFF=NO']
    bands = []
    for filename, label, unit, fitted in OUTPUTS:
        dtype = gdal.GDT_Float32 if fitted else gdal.GDT_Byte
        ds = stack.enter_context(gdal.GetDriverByName('GTiff').Create('/output/' + filename, width, height, 1, dtype, options))
        ds.SetGeoTransform(grid['geotransform'])
        ds.SetSpatialRef(crs)
        ds.SetMetadataItem('AREA_OR_POINT', grid['pixelRegistration'])
        band = ds.GetRasterBand(1)
        band.SetDescription(label)
        band.SetUnitType(unit)
        if fitted:
            band.SetNoDataValue(float('nan'))
        bands.append(band)
    return bands


def readback(gdal, osr, stack, crs, grid):
    bands = []
    for filename, label, unit, fitted in OUTPUTS:
        ds, other_crs, other_grid = open_grid(gdal, osr, Path('/output/' + filename))
        stack.enter_context(ds)
        require(ds.RasterCount == 1 and same_grid(crs, grid, other_crs, other_grid), 'OUTPUT_QC_FAILED')
        band = ds.GetRasterBand(1)
        marker = band.GetNoDataValue()
        dtype = gdal.GDT_Float32 if fitted else gdal.GDT_Byte
        require(band.DataType == dtype and band.GetDescription() == label and band.GetUnitType() == unit
                and (marker is not None and math.isnan(marker) if fitted else marker is None), 'OUTPUT_QC_FAILED')
        bands.append(band)
    return bands


def compute(gdal, osr, np, request):
    from contextlib import ExitStack

    elapsed = request['elapsedSeconds']
    minimum = request['minObservations']
    seconds_per_year = request['secondsPerYear']
    require(3 <= len(elapsed) <= 8 and all(type(t) is int for t in elapsed)
            and elapsed[0] == 0 and all(a < b for a, b in zip(elapsed, elapsed[1:]))
            and type(minimum) is int and 3 <= minimum <= len(elapsed)
            and seconds_per_year == 31556952, 'DECLARATION_INVALID')
    times = np.asarray(elapsed, dtype=np.float64)[:, None, None]
    with ExitStack() as retained:
        pairs, crs, grid = inputs(gdal, osr, retained, len(times))
        width, height = grid['dimensions']
        windows = [(0, row, width, min(STRIPE_HEIGHT, height - row)) for row in range(0, height, STRIPE_HEIGHT)]
        histogram = np.zeros(len(times) + 1, dtype=np.int64)
        date_counts = [dict(valid=0, maskExcluded=0, maskUnknown=0, invalidInput=0) for _ in pairs]
        low = high = None
        with ExitStack() as writing:
            bands = output_bands(gdal, writing, crs, grid)
            for window in windows:
                arrays, tallies = summarize_rows(gdal, np, pairs, window, times, minimum, seconds_per_year)
                count, median, slopes = arrays
                histogram += np.bincount(count.ravel(), minlength=len(histogram))
                for total, stripe in zip(date_counts, tallies, strict=True):
                    for key, value in stripe.items():
                        total[key] += value
                eligible = count >= minimum
                require(np.array_equal(np.isfinite(slopes), eligible) and np.array_equal(np.isfinite(median), eligible),
                        'OUTPUT_QC_FAILED')
                if np.any(eligible):
                    lo, hi = float(slopes[eligible].min()), float(slopes[eligible].max())
                    low = lo if low is None else min(low, lo)
                    high = hi if high is None else max(high, hi)
                for band, data in zip(bands, arrays, strict=True):
                    band.WriteArray(data, 0, window[1])
        verified = readback(gdal, osr, retained, crs, grid)
        observed_histogram = np.zeros_like(histogram)
        fits = 0
        for window in windows:
            arrays, _ = summarize_rows(gdal, np, pairs, window, times, minimum, seconds_per_year)
            stored = [band.ReadAsArray(*window) for band in verified]
            require(all(np.array_equal(actual, expected, equal_nan=True)
                        for actual, expected in zip(stored, arrays, strict=True)), 'OUTPUT_QC_FAILED')
            count, median, slope = stored
            fitted = np.isfinite(slope)
            require(np.array_equal(fitted, count >= minimum) and np.array_equal(fitted, np.isfinite(median)),
                    'OUTPUT_QC_FAILED')
            observed_histogram += np.bincount(count.ravel(), minlength=len(histogram))
            fits += int(fitted.sum())
        require(np.array_equal(histogram, observed_histogram), 'OUTPUT_QC_FAILED')
        return dict(status='ok', **grid, pixelCount=width * height, observationHistogram=observed_histogram.tolist(),
                    dateCounts=date_counts, fitPixels=fits, insufficientPixels=width * height - fits,
                    slopeRange=[low, high] if fits else None)


def main():
    try:
        gdal,osr,np=backend()
        if sys.argv[1:]==['--probe']:
            result=dict(status='ready',build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            result=compute(gdal,osr,np,json.loads(Path('/input/request.json').read_text()))
    except Refusal as exc:
        result=dict(status='error',code=str(exc))
    except Exception:
        result=dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__=='__main__':
    main()
