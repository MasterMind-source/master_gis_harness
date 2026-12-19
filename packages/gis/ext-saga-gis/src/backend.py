"""Run the approved SAGA mean and publish a strict-neighborhood GeoTIFF."""

from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import os
import re
import shutil
import subprocess
import sys

import numpy as np
from osgeo import gdal, osr

_recipe_spec = spec_from_file_location('recipe_worker', Path(__file__).with_name('recipe_worker.py'))
recipes = module_from_spec(_recipe_spec)
_recipe_spec.loader.exec_module(recipes)

SAGA = '/saga/launch' if Path('/saga/launch').is_file() else '/saga/bin/saga_cmd'
SOURCE = Path('/input/source.tif')
OUTPUT = Path('/output/filtered.tif')
SCRATCH = Path('/tmp')
GRID_IN = SCRATCH / 'source.sdat'
GRID_OUT = SCRATCH / 'filtered.sdat'
NODATA = -16777216
GDAL_VERSION = '3.11.5'
SAGA_VERSION = '9.8.0'
EPSG = 26918
TOLERANCE = 1e-8


class Refusal(Exception):
    """Stable failure code passed to the Host."""


def check(condition, code):
    if not condition:
        raise Refusal(code)


def inspect_backend():
    check(gdal.VersionInfo('RELEASE_NAME') == GDAL_VERSION
          and all(gdal.GetDriverByName(name) for name in ('GTiff', 'SAGA')), 'BACKEND_UNAVAILABLE')
    version = subprocess.run([SAGA, '--version'], capture_output=True, text=True, check=False)
    check(version.returncode == 0 and version.stdout.strip() == f'SAGA Version: {SAGA_VERSION}', 'BACKEND_UNAVAILABLE')
    probe = subprocess.run([SAGA, '-c=1', 'grid_filter', '0'], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, check=False)
    doc = probe.stdout + '\n' + probe.stderr
    check(probe.returncode == 1 and len(doc) < 8192
          and re.search(r'^tool\s*:\s*Simple Filter$', doc, re.MULTILINE)
          and re.search(r'^identifier\s*:\s*0$', doc, re.MULTILINE), 'BACKEND_UNAVAILABLE')
    usage = 'Usage: saga_cmd grid_filter 0 [-INPUT <str>] [-RESULT <str>] [-METHOD <str>] [-KERNEL_TYPE <str>] [-KERNEL_RADIUS <num>]'
    check(usage in doc and all(choice in doc for choice in ('[0] Smooth', '[1] Sharpen', '[2] Edge', '[0] Square', '[1] Circle')),
          'BACKEND_UNAVAILABLE')
    schema_text = doc[doc.index(usage):].strip()
    return {'status': 'ready', 'saga': SAGA_VERSION, 'gdal': GDAL_VERSION,
            'usageSha256': sha256(schema_text.encode()).hexdigest()}


def open_raster(path, driver, code):
    try:
        ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=[driver], sibling_files=[])
    except RuntimeError as err:
        raise Refusal(code) from err
    check(ds is not None and ds.RasterCount == 1, code)
    return ds


def source_grid(ds, max_cells):
    shape = (ds.RasterYSize, ds.RasterXSize)
    check(0 < shape[0] <= 4096 and 0 < shape[1] <= 4096 and shape[0] * shape[1] <= max_cells,
          'BUDGET_EXCEEDED')
    srs = ds.GetSpatialRef()
    expected = osr.SpatialReference()
    expected.ImportFromEPSG(EPSG)
    expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if srs:
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    transform = ds.GetGeoTransform(can_return_null=True)
    check(srs is not None and srs.IsSame(expected) and transform is not None, 'FORMAT_UNSUPPORTED')
    x, dx, rx, y, ry, dy = transform
    check(rx == 0 and ry == 0 and 0.1 <= dx <= 1000 and abs(dx + dy) <= TOLERANCE
          and all(np.isfinite(v) and abs(v) <= 1e7 for v in (x, y, x + dx * shape[1], y + dy * shape[0])),
          'FORMAT_UNSUPPORTED')
    return shape, transform, srs


def assert_native_grid(ds, shape, transform):
    native = ds.GetGeoTransform(can_return_null=True)
    check((ds.RasterYSize, ds.RasterXSize) == shape and native is not None
          and all(abs(a - b) <= TOLERANCE for a, b in zip(transform, native)), 'OUTPUT_QC_FAILED')


def complete_windows(valid, radius):
    height, width = valid.shape
    padded = np.pad(valid, radius, constant_values=False)
    eligible = np.ones(valid.shape, dtype=bool)
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            if dx * dx + dy * dy <= radius * radius:
                y, x = dy + radius, dx + radius
                eligible &= padded[y:y + height, x:x + width]
    return eligible


def execute(job):
    algorithm, operation, params = recipes.select(job['recipeJob'], 'grid_filter:0:smooth_circle', {'radiusCells': job['radiusCells']})
    snapshot = job['recipeJob']['assetSnapshotDigest']
    legacy = algorithm == 'grid_filter:0:smooth_circle'
    with open_raster(SOURCE, 'GTiff', 'FORMAT_UNSUPPORTED') as src:
        check(src.GetFileList() == [str(SOURCE)], 'FORMAT_UNSUPPORTED')
        shape, transform, srs = source_grid(src, job['maxCells'])
        band = src.GetRasterBand(1)
        units = band.GetUnitType()
        source_nodata = band.GetNoDataValue()
        check(band.DataType == gdal.GDT_Float32 and band.GetScale() in (None, 1)
              and band.GetOffset() in (None, 0) and units in ('', 'm')
              and band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA)
              and (source_nodata is None or np.isfinite(source_nodata)), 'FORMAT_UNSUPPORTED')
        values = band.ReadAsArray()
        valid = band.GetMaskBand().ReadAsArray() != 0
        check(valid.any() and np.isfinite(values[valid]).all() and (np.abs(values[valid]) <= 1e7).all(),
              'FORMAT_UNSUPPORTED')

    # SAGA works on a planar intermediate. Restore the checked input CRS only after its grid matches.
    native_source = np.where(valid, values, NODATA)
    with gdal.GetDriverByName('SAGA').Create(str(GRID_IN), shape[1], shape[0], 1, gdal.GDT_Float32) as native:
        native.SetGeoTransform(transform)
        band = native.GetRasterBand(1)
        band.SetNoDataValue(NODATA)
        band.WriteArray(native_source)
    with open_raster(GRID_IN, 'SAGA', 'OUTPUT_QC_FAILED') as native:
        assert_native_grid(native, shape, transform)
        check(np.array_equal(native.ReadAsArray(), native_source), 'OUTPUT_QC_FAILED')

    command = [SAGA, '-f=q', '-c=1', *recipes.arguments(operation, params)]
    done = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=False)
    check(done.returncode == 0, 'PROCESS_FAILED')
    expected_files = {'source.sgrd', 'source.sdat', 'filtered.sgrd', 'filtered.sdat', 'filtered.mgrd'}
    check({path.name for path in SCRATCH.iterdir()} == expected_files
          and all(path.is_file() and not path.is_symlink() for path in SCRATCH.iterdir()), 'OUTPUT_QC_FAILED')
    with open_raster(GRID_OUT, 'SAGA', 'OUTPUT_QC_FAILED') as native:
        assert_native_grid(native, shape, transform)
        nband = native.GetRasterBand(1)
        eligible = nband.GetMaskBand().ReadAsArray() != 0
        raster = nband.ReadAsArray(buf_type=gdal.GDT_Float32)
        if legacy:
            complete = complete_windows(valid, params['radiusCells'])
            check(nband.DataType == gdal.GDT_Float32 and eligible[complete].all(), 'OUTPUT_QC_FAILED')
            eligible = complete
            check((raster[eligible] >= values[valid].min()).all()
                  and (raster[eligible] <= values[valid].max()).all(), 'OUTPUT_QC_FAILED')
        else:
            units = ''
        accepted = raster[eligible]
        check(np.isfinite(accepted).all() and (accepted != NODATA).all(), 'OUTPUT_QC_FAILED')
        masked = np.where(eligible, raster, NODATA)

    export = SCRATCH / 'result.tif'
    with gdal.GetDriverByName('GTiff').Create(str(export), shape[1], shape[0], 1, gdal.GDT_Float32,
                                             options=['COMPRESS=DEFLATE']) as result:
        result.SetGeoTransform(transform)
        result.SetSpatialRef(srs)
        band = result.GetRasterBand(1)
        band.SetNoDataValue(NODATA)
        if units:
            band.SetUnitType(units)
        band.WriteArray(masked)
    with open_raster(export, 'GTiff', 'OUTPUT_QC_FAILED') as result:
        assert_native_grid(result, shape, transform)
        ref = result.GetSpatialRef()
        band = result.GetRasterBand(1)
        check(ref is not None, 'OUTPUT_QC_FAILED')
        ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        check(ref.IsSame(srs) and band.DataType == gdal.GDT_Float32 and band.GetNoDataValue() == NODATA
              and band.GetUnitType() == units and result.GetFileList() == [str(export)]
              and np.array_equal(band.ReadAsArray(), masked), 'OUTPUT_QC_FAILED')
    size = export.stat().st_size
    check(0 < size <= 8388608, 'BUDGET_EXCEEDED')
    shutil.copyfile(export, OUTPUT)
    x, dx, _, y, _, dy = transform
    return {
        'status': 'ok', 'recipeAlgorithm': algorithm, 'assetSnapshotDigest': snapshot, 'hash': sha256(export.read_bytes()).hexdigest(), 'size': size,
        'validCells': int(eligible.sum()), 'sourceValidCells': int(valid.sum()),
        'valueUnit': 'm' if units else 'UNKNOWN', 'sourceNoData': source_nodata, 'gdal': GDAL_VERSION,
        'grid': {'crs': f'EPSG:{EPSG}', 'rows': shape[0], 'cols': shape[1], 'cellSize': dx,
                 'west': x, 'east': x + dx * shape[1], 'north': y, 'south': y + dy * shape[0]},
    }


def main():
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    try:
        result = (inspect_backend() if sys.argv[1:] == ['--probe']
                  else execute(json.loads(Path('/input/request.json').read_bytes())))
    except (Refusal, recipes.RecipeRefusal) as err:
        result = {'status': 'error', 'code': str(err)}
    except (RuntimeError, ValueError, OSError, KeyError):
        result = {'status': 'error', 'code': 'PROCESS_FAILED'}
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main()
