"""Score fixed-size, quality-eligible Landsat template windows."""
from hashlib import sha256
import csv
import json
import math
from pathlib import Path
import os
import resource
import sys

PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
HEADER = ('detection_id', 'x_min', 'y_min', 'x_max_exclusive', 'y_max_exclusive', 'sum_abs_dn')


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
        (resource.RLIMIT_FSIZE, LIMITS['maxCsvBytes']),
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
    gdal_version = gdal.VersionInfo('RELEASE_NAME')
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    require(gdal_version == PROFILE['gdal'] and proj == PROFILE['proj'] and np.__version__ == PROFILE['numpy']
            and sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() == PROFILE['projDatabaseSha256']
            and gdal.GetDriverByName('GTiff') is not None, 'BACKEND_UNAVAILABLE')
    return gdal, osr, np


def read_grid(gdal, osr, np, path, is_template):
    with path.open('rb') as file:
        require(file.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        raster = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    with raster:
        require(raster.GetFileList() == [str(path)] and not raster.GetSubDatasets(), 'INVALID_RASTER')
        width, height = raster.RasterXSize, raster.RasterYSize
        require(0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
                and width * height <= LIMITS['maxPixels'], 'BUDGET_EXCEEDED')
        if is_template:
            require(3 <= width <= LIMITS['maxTemplateSide'] and 3 <= height <= LIMITS['maxTemplateSide'],
                    'TEMPLATE_INVALID')
        transform = raster.GetGeoTransform(can_return_null=True)
        crs = raster.GetSpatialRef()
        registration = raster.GetMetadataItem('AREA_OR_POINT')
        require(transform is not None and all(map(math.isfinite, transform))
                and abs(transform[0]) <= 1e9 and abs(transform[3]) <= 1e9
                and transform[1] == 30 and transform[5] == -30 and transform[2] == transform[4] == 0
                and registration in ('Area', 'Point') and raster.GetGCPCount() == 0
                and not raster.GetMetadata('RPC') and not raster.GetMetadata('GEOLOCATION')
                and crs is not None and crs.IsProjected() and not crs.IsCompound()
                and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
        crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
        require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
        require(raster.RasterCount == 1, 'BAND_INVALID')
        band = raster.GetRasterBand(1)
        require(band.DataType == gdal.GDT_UInt16 and band.GetNoDataValue() == 0
                and band.GetUnitType() == 'DN' and band.GetScale() in (None, 1)
                and band.GetOffset() in (None, 0), 'BAND_INVALID')
        require(band.GetMaskFlags() == gdal.GMF_PER_DATASET, 'MASK_INVALID')
        try:
            data = band.ReadAsArray()
            mask = band.GetMaskBand().ReadAsArray()
        except RuntimeError as exc:
            raise Refusal('INVALID_RASTER') from exc
        require(mask.shape == data.shape == (height, width) and np.isin(mask, (0, 255)).all(), 'MASK_INVALID')
        enabled = (mask == 255) & (data != 0)
        if is_template:
            require(enabled.all() and data.min() != data.max(), 'TEMPLATE_INVALID')
        grid = dict(dimensions=[width, height], geotransform=transform, pixelRegistration=registration, crsWkt=wkt)
        return data.astype(np.int32), enabled, crs, grid


def find_candidates(np, scene, enabled, template, threshold):
    height, width = template.shape
    windows = np.lib.stride_tricks.sliding_window_view
    eligible = windows(enabled, template.shape).all(axis=(-1, -2))
    count = int(eligible.sum())
    require(count > 0, 'NO_ELIGIBLE_WINDOWS')
    candidates = []
    # Bound the temporary difference array independently of scene size.
    block_rows = max(1, 262144 // (eligible.shape[1] * height * width))
    for start in range(0, eligible.shape[0], block_rows):
        stop = min(eligible.shape[0], start + block_rows)
        allowed = eligible[start:stop]
        if not allowed.any():
            continue
        block = windows(scene[start:stop + height - 1], template.shape)
        differences = block[allowed] - template
        np.abs(differences, out=differences)
        distances = differences.sum(axis=(-1, -2), dtype=np.int32)
        rows, columns = np.nonzero(allowed)
        matches = np.flatnonzero(distances <= threshold)
        require(len(candidates) + len(matches) <= LIMITS['maxCandidates'], 'BUDGET_EXCEEDED')
        candidates.extend((int(distances[index]), int(rows[index]) + start, int(columns[index]))
                          for index in matches)
    return count, sorted(candidates)


def suppress(candidates, width, height, iou_percent):
    selected = []
    area = width * height
    for distance, row, column in candidates:
        for _, prev_row, prev_column in selected:
            intersect = max(0, width - abs(column - prev_column)) * max(0, height - abs(row - prev_row))
            if intersect * 100 > (2 * area - intersect) * iou_percent:
                break
        else:
            require(len(selected) < LIMITS['maxDetections'], 'BUDGET_EXCEEDED')
            selected.append((distance, row, column))
    return selected


def compute(gdal, osr, np, request):
    scene, enabled, crs, grid = read_grid(gdal, osr, np, Path('/input/scene.tif'), False)
    template, _, template_crs, template_grid = read_grid(gdal, osr, np, Path('/input/template.tif'), True)
    height, width = template.shape
    rows, columns = scene.shape
    require(rows >= height and columns >= width and crs.IsSame(template_crs)
            and grid['pixelRegistration'] == template_grid['pixelRegistration'], 'GRID_MISMATCH')
    total = (rows - height + 1) * (columns - width + 1)
    require(total * template.size <= LIMITS['maxComparisons'], 'BUDGET_EXCEEDED')
    eligible, candidates = find_candidates(np, scene, enabled, template, request['maxMeanDifferenceDn'] * template.size)
    selected = suppress(candidates, width, height, request['overlapPercent'])
    path = Path('/output/detections.csv')
    records = [(index, column, row, column + width, row + height, distance)
               for index, (distance, row, column) in enumerate(selected, 1)]
    with path.open('x', newline='') as stream:
        writer = csv.writer(stream, lineterminator='\n')
        writer.writerow(HEADER)
        writer.writerows(records)
    with path.open(newline='') as stream:
        reader = csv.reader(stream)
        require(tuple(next(reader)) == HEADER, 'OUTPUT_QC_FAILED')
        observed = [tuple(map(int, line)) for line in reader]
    require(observed == records, 'OUTPUT_QC_FAILED')
    for _, x, y, right, bottom, score in observed:
        pixels = scene[y:bottom, x:right]
        require(enabled[y:bottom, x:right].all() and int(np.abs(pixels - template).sum()) == score,
                'OUTPUT_QC_FAILED')
    return dict(status='ok', sceneGrid=grid, templateGrid=template_grid, totalWindows=total,
                eligibleWindows=eligible, candidateCount=len(candidates), detectionCount=len(observed))


def main():
    try:
        gdal, osr, np = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}")
        else:
            result = compute(gdal, osr, np, json.loads(Path('/input/request.json').read_text()))
    except (ImportError, OSError):
        result = dict(status='error', code='BACKEND_UNAVAILABLE' if sys.argv[1:] == ['--probe'] else 'BACKEND_FAILED')
    except Refusal as exc:
        result = dict(status='error', code=str(exc))
    except Exception:
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
