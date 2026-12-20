"""Diagnose translation using fixed windows on two same-grid GeoTIFFs."""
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


METHOD = {
    'window_size_px': 32, 'search_radius_px': 8, 'min_peak': 0.60,
    'min_margin': 0.025, 'max_window_deviation_px': 0.75,
}
WINDOW = METHOD['window_size_px']
RADIUS = METHOD['search_radius_px']


def read_band(gdal, osr, np, path, index):
    with path.open('rb') as file:
        require(file.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        raster = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(raster.GetFileList() == [str(path)] and not raster.GetSubDatasets(), 'INVALID_RASTER')
    shape = raster.RasterXSize, raster.RasterYSize
    require(min(shape) >= 128, 'INVALID_RASTER')
    require(max(shape) <= LIMITS['maxDimension'] and math.prod(shape) <= LIMITS['maxSourcePixels'],
            'BUDGET_EXCEEDED')
    require(1 <= index <= raster.RasterCount <= 32, 'BAND_INVALID')
    transform = raster.GetGeoTransform(can_return_null=True)
    crs = raster.GetSpatialRef()
    require(transform is not None and all(map(math.isfinite, transform))
            and math.isfinite(transform[0] + shape[0] * transform[1])
            and math.isfinite(transform[3] + shape[1] * transform[5])
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0
            and raster.GetGCPCount() == 0 and not raster.GetMetadata('RPC') and not raster.GetMetadata('GEOLOCATION')
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    registration = raster.GetMetadataItem('AREA_OR_POINT')
    require(registration in ('Area', 'Point'), 'UNSUPPORTED_GRID')
    band = raster.GetRasterBand(index)
    require(band.DataType in (gdal.GDT_Byte, gdal.GDT_UInt16, gdal.GDT_Int16, gdal.GDT_Float32)
            and band.GetColorInterpretation() not in (gdal.GCI_PaletteIndex, gdal.GCI_AlphaBand), 'BAND_INVALID')
    flags = band.GetMaskFlags()
    require(flags in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA), 'UNSUPPORTED_VALIDITY')
    scale, offset = band.GetScale(), band.GetOffset()
    require((scale is None or math.isfinite(scale) and scale > 0)
            and (offset is None or math.isfinite(offset)), 'BAND_INVALID')
    nodata = band.GetNoDataValue()
    require(nodata is None or math.isfinite(nodata) or (math.isnan(nodata) and band.DataType == gdal.GDT_Float32),
            'UNSUPPORTED_VALIDITY')
    try:
        values = band.ReadAsArray().astype(np.float64)
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    valid = np.isfinite(values)
    if nodata is not None:
        valid &= values != nodata
    # Calibrate only eligible samples so an out-of-domain NoData marker stays masked.
    with np.errstate(over='ignore', invalid='ignore'):
        physical = values[valid] * (scale if scale is not None else 1) + (offset if offset is not None else 0)
    require(np.isfinite(physical).all(), 'BAND_INVALID')
    values[valid] = physical
    return dict(shape=shape, transform=transform, crs=crs, registration=registration,
                values=values, valid=valid, datatype=gdal.GetDataTypeName(band.DataType),
                nodata=str(nodata) if nodata is not None else None,
                scale=scale, offset=offset)


def gradients(np, patch):
    return np.stack((patch[1:-1, 2:] - patch[1:-1, :-2],
                     patch[2:, 1:-1] - patch[:-2, 1:-1]))


def unit_vector(np, vector):
    centered = vector - vector.mean(axis=(1, 2), keepdims=True)
    magnitude = float(np.linalg.norm(centered.ravel()))
    noise_floor = float(np.max(np.abs(vector))) * 1e-12
    return centered / magnitude if magnitude > noise_floor else None


def subpixel(before, peak, after):
    curvature = before - 2 * peak + after
    if curvature >= 0:
        return 0.0
    return float(0.5 * (before - after) / curvature)


def correlate(np, reference, target, center):
    x, y = center
    left, top = x - WINDOW // 2, y - WINDOW // 2
    right, bottom = left + WINDOW, top + WINDOW
    source = np.s_[top - 1:bottom + 1, left - 1:right + 1]
    support = np.s_[top - RADIUS - 1:bottom + RADIUS + 1, left - RADIUS - 1:right + RADIUS + 1]
    result = dict(center_px=center, state='INSUFFICIENT_SUPPORT', peak=None, margin=None,
                  integer_offset_px=None, candidate_offset_px=None)
    if not reference['valid'][source].all() or not target['valid'][support].all():
        return result
    result['state'] = 'LOW_TEXTURE'
    template = unit_vector(np, gradients(np, reference['values'][source]))
    if template is None:
        return result
    moving = gradients(np, target['values'][support])
    size = 2 * RADIUS + 1
    scores = np.full((size, size), np.nan)
    for row, column in np.ndindex(size, size):
        window = moving[:, row:row + WINDOW, column:column + WINDOW]
        unit = unit_vector(np, window)
        if unit is not None:
            scores[row, column] = np.clip(np.sum(template * unit), -1.0, 1.0)
    if not np.isfinite(scores).any():
        return result
    row, column = np.unravel_index(np.nanargmax(scores), scores.shape)
    peak = float(scores[row, column])
    alternatives = scores.copy()
    alternatives[max(0, row - 1):row + 2, max(0, column - 1):column + 2] = np.nan
    margin = float(peak - np.nanmax(alternatives)) if np.isfinite(alternatives).any() else None
    dx, dy = int(column) - RADIUS, int(row) - RADIUS
    result.update(peak=peak, margin=margin, integer_offset_px=(dx, dy))
    if peak < METHOD['min_peak']:
        result['state'] = 'LOW_CORRELATION'
    elif margin is None or margin < METHOD['min_margin']:
        result['state'] = 'AMBIGUOUS'
    elif abs(dx) == RADIUS or abs(dy) == RADIUS:
        result['state'] = 'SEARCH_BOUNDARY'
    elif not all(map(math.isfinite, (scores[row, column - 1], scores[row, column + 1],
                                    scores[row - 1, column], scores[row + 1, column]))):
        result['state'] = 'LOW_TEXTURE'
    else:
        result.update(state='ACCEPTED', candidate_offset_px=(
            dx + subpixel(scores[row, column - 1], peak, scores[row, column + 1]),
            dy + subpixel(scores[row - 1, column], peak, scores[row + 1, column])))
    return result


def diagnose(gdal, osr, np, request):
    reference = read_band(gdal, osr, np, Path('/input/reference.tif'), request['referenceBand'])
    target = read_band(gdal, osr, np, Path('/input/target.tif'), request['targetBand'])
    require(all(reference[key] == target[key] for key in ('shape', 'transform', 'registration'))
            and reference['crs'].IsSame(target['crs']), 'GRID_MISMATCH')
    width, height = reference['shape']
    centers = [(width // 4, height // 4), (3 * width // 4, height // 4), (width // 2, height // 2),
               (width // 4, 3 * height // 4), (3 * width // 4, 3 * height // 4)]
    windows = [correlate(np, reference, target, center) for center in centers]
    selected = [window for window in windows if window['state'] == 'ACCEPTED']
    state, candidate, deviation = 'INSUFFICIENT_WINDOWS', None, None
    # Three noncollinear centers are the minimum spatial support for a common diagnostic.
    if len(selected) >= 3 and np.linalg.matrix_rank([[*window['center_px'], 1] for window in selected]) == 3:
        offsets = np.array([window['candidate_offset_px'] for window in selected])
        median = np.median(offsets, axis=0)
        deviation = float(np.max(np.linalg.norm(offsets - median, axis=1)))
        state = 'INCONSISTENT_WINDOWS'
        if deviation <= METHOD['max_window_deviation_px']:
            state, candidate = 'CANDIDATE', median.tolist()
    wkt = reference['crs'].ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return dict(status='ok', diagnostic=state, dimensions=[width, height],
                geotransform=reference['transform'], crs_wkt=wkt, pixel_registration=reference['registration'],
                bands=[{key: dataset[key] for key in ('datatype', 'nodata', 'scale', 'offset')}
                       for dataset in (reference, target)],
                windows=windows, accepted_windows=len(selected), candidate_offset_px=candidate,
                max_window_deviation_px=deviation)


def main():
    try:
        gdal, osr, np = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            result = diagnose(gdal, osr, np, json.loads(Path('/input/request.json').read_text()))
    except Refusal as exc:
        result = dict(status='error', code=str(exc))
    except Exception:
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
