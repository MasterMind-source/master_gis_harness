"""Validate one raster grid and execute the fixed GRASS focal median recipe."""

from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import os
import shutil
import subprocess
import sys

import numpy as np
from osgeo import gdal, osr

_recipe_spec = spec_from_file_location('recipe_worker', Path(__file__).with_name('recipe_worker.py'))
recipes = module_from_spec(_recipe_spec)
_recipe_spec.loader.exec_module(recipes)

BIN = Path('/usr/lib64/grass84/bin')
ROOT = Path('/tmp')
SOURCE = Path('/input/source.tif')
RESULT = Path('/output/filtered.tif')
EXPORT = ROOT / 'filtered.tif'
NODATA = -1e30
GDAL_VERSION = '3.11.5'
EPSG = 26918
COORDINATE_TOLERANCE = 1e-8


class Refusal(Exception):
    """Stable worker error exchanged with the publishing Host."""


def check(condition, code):
    if not condition:
        raise Refusal(code)


def grass(module, *args, capture=False, code='PROCESS_FAILED'):
    result = subprocess.run(
        [str(BIN / module), *args], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture else None, check=False, text=True,
    )
    check(result.returncode == 0, code)
    if capture:
        check(len(result.stdout) <= 8192, code)
        return dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    return None


def inspect_environment():
    check(gdal.VersionInfo('RELEASE_NAME') == GDAL_VERSION, 'BACKEND_UNAVAILABLE')
    check(gdal.GetDriverByName('GTiff') is not None, 'BACKEND_UNAVAILABLE')
    session = grass('g.gisenv', '-n', capture=True, code='BACKEND_UNAVAILABLE')
    project = Path(session['GISDBASE']).resolve()
    check(project.parent == ROOT and session['LOCATION_NAME'] == 'tmpproject'
          and session['MAPSET'] == 'PERMANENT', 'BACKEND_UNAVAILABLE')
    projection = grass('g.proj', '-g', capture=True, code='BACKEND_UNAVAILABLE')
    check(projection.get('srid') == 'EPSG:26918', 'BACKEND_UNAVAILABLE')


def open_tiff(path, code, update=False):
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | (gdal.OF_UPDATE if update else gdal.OF_READONLY),
                              allowed_drivers=['GTiff'], sibling_files=[])
    except RuntimeError as err:
        raise Refusal(code) from err
    check(dataset is not None and dataset.RasterCount == 1 and dataset.GetFileList() == [str(path)], code)
    return dataset


def assert_grid(dataset, region, code):
    transform = dataset.GetGeoTransform(can_return_null=True)
    srs = dataset.GetSpatialRef()
    expected = osr.SpatialReference()
    expected.ImportFromEPSG(EPSG)
    expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if srs:
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    check(srs is not None and srs.IsSame(expected)
          and dataset.RasterYSize == region['rows'] and dataset.RasterXSize == region['cols']
          and transform is not None, code)
    x, dx, rx, y, ry, dy = transform
    check(rx == 0 and ry == 0 and 0.1 <= dx <= 1000 and abs(dx + dy) <= COORDINATE_TOLERANCE, code)
    observed = (x, y + dy * dataset.RasterYSize, x + dx * dataset.RasterXSize, y)
    requested = (region['west'], region['south'], region['east'], region['north'])
    check(all(abs(actual - requested) <= COORDINATE_TOLERANCE
              for actual, requested in zip(observed, requested)), code)
    return dx


def filter_raster(job):
    algorithm, operation, params = recipes.select(job['recipeJob'], 'r.neighbors', {})
    snapshot = job['recipeJob']['assetSnapshotDigest']
    region = job['region']
    source = open_tiff(SOURCE, 'FORMAT_UNSUPPORTED')
    check(source.RasterXSize * source.RasterYSize <= job['maxCells'], 'BUDGET_EXCEEDED')
    resolution = assert_grid(source, region, 'REGION_INVALID')
    band = source.GetRasterBand(1)
    units = band.GetUnitType()
    check(band.DataType == gdal.GDT_Float32 and band.GetScale() in (None, 1)
          and band.GetOffset() in (None, 0) and units in ('', 'm')
          and band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA), 'FORMAT_UNSUPPORTED')
    source_nodata = band.GetNoDataValue()
    check(source_nodata is None or np.isfinite(source_nodata), 'FORMAT_UNSUPPORTED')
    values = band.ReadAsArray()
    valid = band.GetMaskBand().ReadAsArray() != 0
    check(np.isfinite(values[valid]).all() and (np.abs(values[valid]) <= 1e7).all(), 'FORMAT_UNSUPPORTED')
    source, band = None, None

    grass('r.in.gdal', '--quiet', f'input={SOURCE}', 'band=1', 'output=source')
    grass('g.region', f'n={region["north"]}', f's={region["south"]}', f'e={region["east"]}',
          f'w={region["west"]}', f'rows={region["rows"]}', f'cols={region["cols"]}')
    observed = grass('g.region', '-g', capture=True)
    match = {'n': 'north', 's': 'south', 'w': 'west', 'e': 'east', 'rows': 'rows', 'cols': 'cols'}
    check(all(abs(float(observed[k]) - region[v]) <= COORDINATE_TOLERANCE for k, v in match.items()),
          'REGION_INVALID')
    grass(*recipes.arguments(operation, params))
    legacy = algorithm == 'r.neighbors'
    units = units if legacy else ''
    grass('r.out.gdal', '-cm', '--quiet', 'input=filtered', f'output={EXPORT}', 'format=GTiff',
          'type=Float64', f'nodata={NODATA}', 'createopt=COMPRESS=DEFLATE')

    if units:
        with open_tiff(EXPORT, 'OUTPUT_QC_FAILED', update=True) as updated:
            updated.GetRasterBand(1).SetUnitType(units)
    with open_tiff(EXPORT, 'OUTPUT_QC_FAILED') as filtered:
        assert_grid(filtered, region, 'OUTPUT_QC_FAILED')
        result = filtered.GetRasterBand(1)
        check(result.DataType == gdal.GDT_Float64 and result.GetNoDataValue() == NODATA
              and result.GetUnitType() == units, 'OUTPUT_QC_FAILED')
        raster = result.ReadAsArray()
        actual_valid = result.GetMaskBand().ReadAsArray() != 0
        check(np.isfinite(raster[actual_valid]).all(), 'OUTPUT_QC_FAILED')
        if legacy:
            expected_valid = np.lib.stride_tricks.sliding_window_view(np.pad(valid, 1), (3, 3)).any(axis=(2, 3))
            check(np.array_equal(expected_valid, actual_valid), 'OUTPUT_QC_FAILED')
            if valid.any():
                check((raster[actual_valid] >= values[valid].min()).all()
                      and (raster[actual_valid] <= values[valid].max()).all(), 'OUTPUT_QC_FAILED')
    size = EXPORT.stat().st_size
    check(0 < size <= 8388608, 'BUDGET_EXCEEDED')
    shutil.copyfile(EXPORT, RESULT)
    return {
        'status': 'ok', 'recipeAlgorithm': algorithm, 'assetSnapshotDigest': snapshot, 'hash': sha256(EXPORT.read_bytes()).hexdigest(), 'size': size,
        'validCells': int(actual_valid.sum()), 'sourceValidCells': int(valid.sum()),
        'valueUnit': 'm' if units else 'UNKNOWN', 'sourceNoData': source_nodata,
        'gdal': GDAL_VERSION, 'resolution': resolution,
    }


def main():
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    try:
        inspect_environment()
        if sys.argv[1:] == ['--probe']:
            result = {'status': 'ready', 'gdal': GDAL_VERSION}
        else:
            result = filter_raster(json.loads(Path('/input/request.json').read_bytes()))
    except (Refusal, recipes.RecipeRefusal) as err:
        result = {'status': 'error', 'code': str(err)}
    except (RuntimeError, ValueError, KeyError, OSError):
        result = {'status': 'error', 'code': 'PROCESS_FAILED'}
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main()
