"""Managed local GDAL viewshed and deterministic line-of-sight worker."""

from contextlib import ExitStack
import hashlib
import json
import math
import os
from pathlib import Path
import resource
import signal
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, parent, publish, require, workspace
from runtime import deny_network

TOOL = 'terrain.visibility'
PLUGIN = 'gis-terrain-visibility'
VERSION = '1.0.0'
NODATA = 255


def finite(value, name, minimum=None):
    require(type(value) in (int, float) and math.isfinite(value), 'INPUT', f'{name} must be finite')
    if minimum is not None:
        require(value >= minimum, 'INPUT', f'{name} must be >= {minimum}')
    return float(value)


def relative_path(value, suffixes, output=False):
    require(isinstance(value, str) and 0 < len(value) <= 1024
            and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value),
            'PATH', 'Use a workspace-relative local path')
    parts = value.split('/')
    require(all(part not in ('', '.', '..') and len(os.fsencode(part)) <= 255 for part in parts),
            'PATH', 'Path traversal and empty components are not allowed')
    require(value.lower().endswith(tuple(suffixes)), 'PATH', 'Unexpected output extension')
    if output:
        require(all(part[0].isalnum() or part[0] in '_-' for part in parts)
                and all(all(c.isalnum() or c in '._-' for c in part) for part in parts),
                'PATH', 'Output path must be ASCII and managed')
    return value


def local_tiff(path):
    from osgeo import gdal
    dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY,
                         allowed_drivers=['GTiff'], sibling_files=[])
    require(dataset is not None and dataset.GetDriver().ShortName == 'GTiff'
            and dataset.GetFileList() == [str(path)], 'DRIVER', 'Expected one self-contained local GeoTIFF')
    return dataset


def projected_grid(dataset, max_cells):
    from osgeo import osr
    width, height = dataset.RasterXSize, dataset.RasterYSize
    require(dataset.RasterCount == 1 and width >= 3 and height >= 3, 'GRID', 'A single band with at least three rows and columns is required')
    require(width * height <= max_cells, 'RESOURCE_LIMIT', 'DEM exceeds maxCells')
    transform = dataset.GetGeoTransform(can_return_null=True)
    require(transform is not None and all(math.isfinite(v) for v in transform)
            and transform[1] > 0 and transform[5] == -transform[1]
            and transform[2] == 0 and transform[4] == 0, 'GRID', 'Use a north-up square-pixel grid')
    srs = dataset.GetSpatialRef()
    code = srs.GetAuthorityCode(None) if srs is not None else None
    require(srs is not None and srs.IsProjected() and not srs.IsCompound() and srs.GetAxesCount() == 2
            and srs.GetLinearUnits() == 1 and srs.GetAuthorityName(None) == 'EPSG' and code,
            'CRS', 'Use a projected metre CRS with an EPSG code')
    canonical = osr.SpatialReference(); require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'Could not resolve EPSG')
    canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(srs.IsSame(canonical), 'CRS', 'DEM CRS differs from its EPSG definition')
    return width, height, transform, srs, f'EPSG:{code}'


def read_elevation(dataset):
    from osgeo import gdal
    import numpy as np
    band = dataset.GetRasterBand(1)
    require(gdal.GetDataTypeName(band.DataType) in ('Byte', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64'),
            'RASTER', 'Expected a scalar elevation band')
    require(band.GetScale() in (None, 1) and band.GetOffset() in (None, 0), 'UNITS', 'Band scale/offset must be identity')
    require(band.GetUnitType().strip().lower() in ('', 'm', 'meter', 'meters', 'metre', 'metres'), 'UNITS', 'DEM elevations must be metres')
    values = band.ReadAsArray(buf_type=gdal.GDT_Float64)
    valid = np.isfinite(values)
    nodata = band.GetNoDataValue()
    if nodata is not None and math.isfinite(nodata): valid &= values != nodata
    if band.GetMaskFlags() != gdal.GMF_ALL_VALID: valid &= band.GetMaskBand().ReadAsArray() != 0
    return values, valid


def pixel(transform, x, y):
    col = (x - transform[0]) / transform[1]
    row = (y - transform[3]) / transform[5]
    return col, row


def ground(values, valid, transform, x, y):
    import numpy as np
    col, row = pixel(transform, x, y)
    ix, iy = int(math.floor(col)), int(math.floor(row))
    if iy < 0 or ix < 0 or iy >= values.shape[0] or ix >= values.shape[1] or not valid[iy, ix]: return None
    return float(values[iy, ix])


def validate_request(args, width, height, transform):
    require(isinstance(args, dict) and set(args).issuperset({'operation', 'dem', 'observer', 'output', 'backend'}), 'INPUT', 'Missing visibility parameters')
    operation = args['operation']; require(operation in ('viewshed', 'line_of_sight'), 'INPUT', 'Unsupported visibility operation')
    require(args['backend'] == 'gdal_viewshed', 'BACKEND_UNAVAILABLE', 'Only the pinned GDAL viewshed backend is enabled')
    observer = args['observer']; require(isinstance(observer, dict) and set(observer) == {'x', 'y', 'height_m'}, 'INPUT', 'Observer requires x, y and height_m')
    observer = {key: finite(observer[key], f'observer.{key}', 0 if key == 'height_m' else None) for key in observer}
    target = args.get('target')
    if operation == 'viewshed':
        require(target is None, 'INPUT', 'Viewshed does not accept target')
        max_distance = finite(args.get('max_distance_m'), 'max_distance_m', 0)
    else:
        require(isinstance(target, dict) and set(target) == {'x', 'y', 'height_m'}, 'INPUT', 'Line of sight requires target')
        target = {key: finite(target[key], f'target.{key}', 0 if key == 'height_m' else None) for key in target}
        max_distance = args.get('max_distance_m')
        if max_distance is not None: max_distance = finite(max_distance, 'max_distance_m', 0)
    refraction = finite(args.get('refraction_coefficient', 0), 'refraction_coefficient', 0)
    require(refraction <= 1, 'INPUT', 'refraction_coefficient must be <= 1')
    curvature = args.get('earth_curvature', 'disabled')
    require(curvature in ('disabled', 'backend_model'), 'INPUT', 'Unsupported earth_curvature mode')
    require(refraction == 0 and curvature == 'disabled', 'BACKEND_UNAVAILABLE',
            'The pinned GDAL backend only supports zero refraction with earth curvature disabled')
    require(max_distance is None or max_distance <= 10_000_000, 'RESOURCE_LIMIT', 'max_distance_m exceeds the host ceiling')
    for name, point in [('observer', observer), ('target', target)]:
        if point is not None:
            col, row = pixel(transform, point['x'], point['y'])
            require(-0.5 <= col < width - 0.5 and -0.5 <= row < height - 0.5, 'INPUT', f'{name} lies outside the DEM')
    return operation, observer, target, max_distance, refraction, curvature


def verify_visibility(path, width, height, transform, srs, values):
    from osgeo import gdal
    dataset = local_tiff(path)
    try:
        actual_srs = dataset.GetSpatialRef(); band = dataset.GetRasterBand(1); arr = band.ReadAsArray()
        require((dataset.RasterXSize, dataset.RasterYSize, dataset.RasterCount) == (width, height, 1)
                and dataset.GetGeoTransform() == transform and actual_srs is not None and actual_srs.IsSame(srs),
                'QC', 'Output dimensions, CRS or grid changed')
        require(band.DataType == gdal.GDT_Byte, 'QC', 'Viewshed output must be Byte')
        require(set(int(v) for v in arr.ravel()) <= {0, 1, NODATA}, 'QC', 'Unexpected viewshed cell value')
        mask = band.GetMaskBand().ReadAsArray()
        require(((arr == NODATA) == (mask == 0)).all(), 'QC', 'Viewshed mask does not match NoData')
        return {'visibleCells': int((arr == 1).sum()), 'blockedCells': int((arr == 0).sum()), 'unknownCells': int((arr == NODATA).sum())}
    finally:
        dataset = None


def line_of_sight(values, valid, transform, observer, target):
    import numpy as np
    observer_ground = ground(values, valid, transform, observer['x'], observer['y'])
    target_ground = ground(values, valid, transform, target['x'], target['y'])
    require(observer_ground is not None, 'NODATA_IN_PATH', 'Observer falls on NoData')
    require(target_ground is not None, 'NODATA_IN_PATH', 'Target falls on NoData')
    oc, orow = pixel(transform, observer['x'], observer['y']); tc, trow = pixel(transform, target['x'], target['y'])
    steps = max(1, int(math.ceil(max(abs(tc - oc), abs(trow - orow)) * 2)))
    eye0 = observer_ground + observer['height_m']; eye1 = target_ground + target['height_m']
    unknown = 0
    for index in range(1, steps):
        fraction = index / steps; x = observer['x'] + fraction * (target['x'] - observer['x']); y = observer['y'] + fraction * (target['y'] - observer['y'])
        terrain = ground(values, valid, transform, x, y)
        if terrain is None: unknown += 1; continue
        if terrain > eye0 + fraction * (eye1 - eye0) + 1e-9:
            return {'status': 'blocked', 'samples': steps + 1, 'unknownSamples': unknown}
    if unknown: return {'status': 'indeterminate', 'samples': steps + 1, 'unknownSamples': unknown}
    return {'status': 'visible', 'samples': steps + 1, 'unknownSamples': 0}


def execute(job, private, version):
    from osgeo import gdal
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL, 'CONTRACT', 'Unexpected visibility tool')
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        operation_hint = args.get('operation') if isinstance(args, dict) else None
        suffixes = ('.tif', '.tiff') if operation_hint == 'viewshed' else ('.json',)
        output_rel = relative_path(args.get('output'), suffixes, output=True)
        output_dir, output_leaf = parent(root, output_rel, stack)
        require(not exists(output_dir, output_leaf), 'OUTPUT_EXISTS', 'Choose a new output name')
        dem_rel = relative_path(args.get('dem'), ('.tif', '.tiff'))
        source = Snapshot(root, dem_rel, private / 'dem.tif', limits['maxFileBytes'])
        dataset = local_tiff(source.destination)
        try:
            width, height, transform, srs, epsg = projected_grid(dataset, limits['maxCells'])
            values, valid = read_elevation(dataset)
            operation, observer, target, max_distance, refraction, curvature = validate_request(args, width, height, transform)
            observer_ground = ground(values, valid, transform, observer['x'], observer['y'])
            require(observer_ground is not None, 'NODATA_IN_PATH', 'Observer falls on NoData')
            model = {'observer': {**observer, 'ground_m': observer_ground}, 'target': None if target is None else {**target, 'ground_m': ground(values, valid, transform, target['x'], target['y'])}, 'refractionCoefficient': refraction, 'earthCurvature': curvature}
            path = private / ('visibility.tif' if operation == 'viewshed' else 'line-of-sight.json')
            if operation == 'viewshed':
                result_dataset = gdal.ViewshedGenerate(dataset.GetRasterBand(1), 'GTiff', str(path), ['TILED=YES', 'COMPRESS=DEFLATE'], observer['x'], observer['y'], observer['height_m'], 0.0, 1.0, 0.0, 0.0, float(NODATA), 0.0, gdal.GVM_Edge, max_distance)
                require(result_dataset is not None, 'BACKEND_FAILED', 'GDAL ViewshedGenerate returned no dataset')
                result_dataset.FlushCache(); result_dataset = None
                domain = verify_visibility(path, width, height, transform, srs, values)
                result = None; media_type = 'image/tiff'
            else:
                result = line_of_sight(values, valid, transform, observer, target)
                domain = {'visibleCells': 1 if result['status'] == 'visible' else 0, 'blockedCells': 1 if result['status'] == 'blocked' else 0, 'unknownCells': result['unknownSamples']}
                path.write_text(json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n', encoding='utf-8')
                media_type = 'application/json'
            data = path.read_bytes(); require(0 < len(data) <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Output exceeds maxOutputBytes')
            sha = hashlib.sha256(data).hexdigest()
            source.verify(root)
            published = publish(output_dir, output_leaf, data, sha)
            require(published, 'OUTPUT_CHANGED', 'Publication identity could not be verified')
            return {'success': True, 'tool': TOOL, **job['context'], 'plugin': PLUGIN, 'pluginVersion': VERSION,
                    'scientific_validation': 'UNVERIFIED',
                    'warnings': ['Visibility is a modelled raster relation; scientific ground-truth validation is not run.'],
                    'operation': operation, 'backend': {'name': 'GDAL', 'gdalVersion': version, 'algorithm': 'ViewshedGenerate'},
                    'source': source.receipt, 'output': {'path': output_rel, 'sha256': sha, 'sizeBytes': len(data), 'mediaType': media_type},
                    'grid': {'width': width, 'height': height, 'crs': epsg, 'geotransform': list(transform), 'pixelSizeMetre': transform[1]},
                    'model': model, 'domain': domain, **({'result': result} if result is not None else {}),
                    'qc': {'status': 'PASSED', 'readbackPassed': True, 'gridUnchanged': True}, 'execution': {'state': 'completed'}}
        finally:
            dataset = None


def run(job, private):
    limits = job['limits']
    deny_network()
    from osgeo import gdal, osr
    import numpy  # noqa: F401
    gdal.UseExceptions(); osr.UseExceptions()
    # GDAL and NumPy load shared libraries with a large virtual address map.
    # Load those trusted runtime dependencies first, then constrain the actual
    # analysis and publication work performed by this worker.
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    version = gdal.VersionInfo('RELEASE_NAME')
    require(version == job['gdalVersion'], 'BACKEND_VERSION', 'Configured GDAL version differs from installed version')
    for key, value in {'GDAL_CONFIG_FILE': '/dev/null', 'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable', 'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'GDAL_NUM_THREADS': '1'}.items(): gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    return execute(job, private, version)


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
        path = Path(sys.argv[2]); require(path.is_absolute() and path.stat().st_size <= 65536, 'CONTRACT', 'Invalid private job')
        job = json.loads(path.read_bytes()); result = run(job, path.parent)
    except Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except ImportError as error:
        result = {'success': False, 'code': 'BACKEND_UNAVAILABLE', 'message': f'GDAL and NumPy Python bindings are required: {error}'}
    except FileNotFoundError:
        result = {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or its directory is missing'}
    except PermissionError:
        result = {'success': False, 'code': 'PERMISSION', 'message': 'Read access or publication was denied'}
    except (RuntimeError, ValueError, OSError) as error:
        result = {'success': False, 'code': 'BACKEND_FAILED', 'message': f'GDAL visibility failed: {type(error).__name__}'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__': main()
