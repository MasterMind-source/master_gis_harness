"""Execute the pinned OTB Sobel application and read back the source grid."""

from hashlib import file_digest, sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
import resource
from pathlib import Path
import shutil
import subprocess
import sys

import numpy as np
from osgeo import gdal, osr

_recipe_spec = spec_from_file_location('recipe_worker', Path(__file__).with_name('recipe_worker.py'))
recipes = module_from_spec(_recipe_spec)
_recipe_spec.loader.exec_module(recipes)

RUNTIME = Path('/otb')
APPLICATIONS = '/otb/lib/otb/applications'
COMMAND = ['/otb/bin/otbApplicationLauncherCommandLine', 'EdgeExtraction', APPLICATIONS]
MANIFEST = Path('/app/backend-files.json')
ENVIRONMENT = {
    **os.environ,
    'LD_LIBRARY_PATH': '/otb/lib',
    'PROJ_DATA': '/otb/share/proj',
    'OTB_APPLICATION_PATH': APPLICATIONS,
    'ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS': '1',
}
SOURCE = Path('/input/source.tif')
OUTPUT = Path('/output/filtered.tif')
SCRATCH = Path('/tmp')
NORMALIZED = SCRATCH / 'input.tif'
RAW = SCRATCH / 'edge.tif'
NODATA = -16777216
GDAL_VERSION = '3.11.5'
EPSG = 26918
USAGE_SHA256 = 'f8b9c6b31f4f234c8b4168c8e7fce8dc270601caff65619d6bb8f57423d01286'
HELP_EXIT = 1
TOLERANCE = 1e-8


class Refusal(Exception):
    """Stable error code passed to the Host."""


def check(condition, code):
    if not condition:
        raise Refusal(code)


def verify_runtime(extra=None):
    manifest = MANIFEST.read_bytes()
    expected = json.loads(manifest)
    if extra:
        check(extra.keys().isdisjoint(expected.keys()), 'BACKEND_UNAVAILABLE')
        expected.update(extra)
        manifest = json.dumps(expected, sort_keys=True).encode()
    observed = {}
    try:
        for parent, dirs, files in RUNTIME.walk(on_error=lambda error: check(False, 'BACKEND_UNAVAILABLE')):
            check(not any((parent / name).is_symlink() for name in dirs), 'BACKEND_UNAVAILABLE')
            for name in files:
                path = parent / name
                relative = str(path.relative_to(RUNTIME))
                check(relative in expected and path.is_file() and not path.is_symlink(), 'BACKEND_UNAVAILABLE')
                with path.open('rb') as file:
                    observed[relative] = file_digest(file, 'sha256').hexdigest()
    except OSError as error:
        raise Refusal('BACKEND_UNAVAILABLE') from error
    check(observed == expected, 'BACKEND_UNAVAILABLE')
    return sha256(manifest).hexdigest()


def inspect_backend(extra=None):
    check(gdal.VersionInfo('RELEASE_NAME') == GDAL_VERSION
          and gdal.GetDriverByName('GTiff') is not None, 'BACKEND_UNAVAILABLE')
    runtime_hash = verify_runtime(extra)
    probe = subprocess.run([*COMMAND, '-help'], env=ENVIRONMENT, capture_output=True, check=False)
    help_text = probe.stdout + probe.stderr
    check(probe.returncode == HELP_EXIT and len(help_text) < 8192
          and b'version 10.0.0' in help_text and sha256(help_text).hexdigest() == USAGE_SHA256, 'BACKEND_UNAVAILABLE')
    return {'status': 'ready', 'version': '10.0.0', 'gdal': GDAL_VERSION,
            'usageSha256': USAGE_SHA256, 'runtimeFilesSha256': runtime_hash}


def open_tiff(path, code):
    try:
        ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY,
                         allowed_drivers=['GTiff'], sibling_files=[])
    except RuntimeError as err:
        raise Refusal(code) from err
    check(ds is not None and ds.RasterCount == 1 and ds.GetFileList() == [str(path)], code)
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
    check(srs is not None and srs.IsSame(expected) and transform is not None and
          ds.GetMetadataItem('AREA_OR_POINT') in (None, 'Area'), 'FORMAT_UNSUPPORTED')
    x, dx, rx, y, ry, dy = transform
    check(rx == 0 and ry == 0 and 0.1 <= dx <= 1000 and abs(dx + dy) <= TOLERANCE
          and all(np.isfinite(v) and abs(v) <= 1e7 for v in (x, y, x + dx * shape[1], y + dy * shape[0])),
          'FORMAT_UNSUPPORTED')
    return shape, transform, srs


def assert_grid(ds, shape, transform, srs):
    observed = ds.GetGeoTransform(can_return_null=True)
    ref = ds.GetSpatialRef()
    if ref:
        ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    check((ds.RasterYSize, ds.RasterXSize) == shape and observed is not None and ref is not None and ref.IsSame(srs)
          and all(abs(a - b) <= TOLERANCE for a, b in zip(transform, observed)), 'OUTPUT_QC_FAILED')


def write_tiff(path, data, shape, transform, srs, units, options=None):
    with gdal.GetDriverByName('GTiff').Create(str(path), shape[1], shape[0], 1, gdal.GDT_Float32,
                                             options=options or []) as tif:
        tif.SetGeoTransform(transform)
        tif.SetSpatialRef(srs)
        band = tif.GetRasterBand(1)
        band.SetNoDataValue(NODATA)
        if units:
            band.SetUnitType(units)
        band.WriteArray(data)


def execute(job):
    algorithm, operation, params = recipes.select(job['recipeJob'], 'EdgeExtraction', {'memoryMb': job['memoryMb']})
    snapshot = job['recipeJob']['assetSnapshotDigest']
    legacy = algorithm == 'EdgeExtraction'
    extra = job.get('recipeBackendHashes', {})
    app = operation.get('dependency')
    if app:
        check('lib/otb/applications/otbapp_' + app + '.so' in extra, 'BACKEND_UNAVAILABLE')
    verify_runtime(extra)
    with open_tiff(SOURCE, 'FORMAT_UNSUPPORTED') as src:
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

    normalized = np.where(valid, values, np.float32(0))
    write_tiff(NORMALIZED, normalized, shape, transform, srs, '')
    with open_tiff(NORMALIZED, 'OUTPUT_QC_FAILED') as staged:
        assert_grid(staged, shape, transform, srs)
        check(np.array_equal(staged.ReadAsArray(), normalized), 'OUTPUT_QC_FAILED')
    command = [COMMAND[0], *recipes.arguments(operation, params)]
    done = subprocess.run(command, env=ENVIRONMENT, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=False)
    peak_backend_rss = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    check(done.returncode == 0, 'PROCESS_FAILED')
    check({path.name for path in SCRATCH.iterdir()} == {'input.tif', 'edge.tif'}
          and all(path.is_file() and not path.is_symlink() for path in SCRATCH.iterdir()), 'OUTPUT_QC_FAILED')

    with open_tiff(RAW, 'OUTPUT_QC_FAILED') as raw:
        assert_grid(raw, shape, transform, srs)
        band = raw.GetRasterBand(1)
        raw_values = band.ReadAsArray(buf_type=gdal.GDT_Float32)
        if legacy:
            check(band.DataType == gdal.GDT_Float32, 'OUTPUT_QC_FAILED')
            eligible = np.lib.stride_tricks.sliding_window_view(np.pad(valid, 1), (3, 3)).all(axis=(2, 3))
            check((raw_values[eligible] >= 0).all() and (raw_values[eligible] <= 1.2e8).all(), 'OUTPUT_QC_FAILED')
        else:
            eligible = valid & (band.GetMaskBand().ReadAsArray() != 0)
            if algorithm == 'Segmentation-meanshift-raster':
                units = ''
        accepted = raw_values[eligible]
        check(np.isfinite(accepted).all() and (accepted != NODATA).all(), 'OUTPUT_QC_FAILED')
        masked = np.where(eligible, raw_values, NODATA)

    export = SCRATCH / 'result.tif'
    write_tiff(export, masked, shape, transform, srs, units, ['COMPRESS=DEFLATE'])
    with open_tiff(export, 'OUTPUT_QC_FAILED') as result:
        assert_grid(result, shape, transform, srs)
        band = result.GetRasterBand(1)
        check(band.DataType == gdal.GDT_Float32 and band.GetNoDataValue() == NODATA
              and band.GetUnitType() == units and np.array_equal(band.ReadAsArray(), masked), 'OUTPUT_QC_FAILED')
    size = export.stat().st_size
    check(0 < size <= 8388608, 'BUDGET_EXCEEDED')
    shutil.copyfile(export, OUTPUT)
    x, dx, _, y, _, dy = transform
    return {
        'status': 'ok', 'recipeAlgorithm': algorithm, 'assetSnapshotDigest': snapshot, 'hash': sha256(export.read_bytes()).hexdigest(), 'size': size,
        'validCells': int(eligible.sum()), 'sourceValidCells': int(valid.sum()),
        'valueUnit': 'm' if units else 'UNKNOWN', 'sourceNoData': source_nodata, 'gdal': GDAL_VERSION,
        'peakBackendRssKiB': peak_backend_rss,
        'grid': {'crs': f'EPSG:{EPSG}', 'rows': shape[0], 'cols': shape[1], 'cellSize': dx,
                 'west': x, 'east': x + dx * shape[1], 'north': y, 'south': y + dy * shape[0]},
    }


def main():
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    try:
        if sys.argv[1:2] == ['--probe']:
            result = inspect_backend(json.loads(sys.argv[2]) if len(sys.argv) == 3 else None)
        else:
            result = execute(json.loads(Path('/input/request.json').read_bytes()))
    except (Refusal, recipes.RecipeRefusal) as err:
        result = {'status': 'error', 'code': str(err)}
    except (RuntimeError, ValueError, OSError, KeyError):
        result = {'status': 'error', 'code': 'PROCESS_FAILED'}
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main()
