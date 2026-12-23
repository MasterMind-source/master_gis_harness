"""Run PySheds D8 on a private, bounded DEM snapshot."""

from contextlib import ExitStack
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import resource
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, require, workspace
from publication import publish_bundle
from runtime import deny_network

TOOL = 'hydro.terrainflow'
CODES = (64, 128, 1, 2, 4, 8, 16, 32)
COMPASS = ('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW')
OFFSETS = ((-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1))
FLAT_ITERATIONS = 1000


def input_path(value):
    require(isinstance(value, str) and 0 < len(value) <= 1024
            and value.lower().endswith(('.tif', '.tiff'))
            and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value)
            and all(part not in ('', '.', '..') and len(os.fsencode(part)) <= 255 for part in value.split('/')),
            'PATH', 'Use a workspace-relative GeoTIFF path')
    return value


def output_name(value):
    require(isinstance(value, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}', value),
            'PATH', 'Use a new ASCII output directory name directly in the workspace')
    return value


def local_tiff(path):
    from osgeo import gdal

    data = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(data is not None and data.GetDriver().ShortName == 'GTiff' and data.GetFileList() == [str(path)],
            'DRIVER', 'Expected a self-contained local GeoTIFF')
    return data


def dem_grid(data, max_cells):
    from osgeo import osr

    width, height = data.RasterXSize, data.RasterYSize
    require(data.RasterCount == 1 and width >= 3 and height >= 3,
            'GRID', 'Use one band with at least three rows and columns')
    require(width * height <= min(max_cells, 262_144), 'RESOURCE_LIMIT', 'DEM exceeds maxCells')
    transform = data.GetGeoTransform(can_return_null=True)
    require(transform is not None and all(map(math.isfinite, transform)) and transform[1] > 0
            and transform[5] == -transform[1] and transform[2] == transform[4] == 0,
            'GRID', 'Use a north-up grid with square pixels')
    srs = data.GetSpatialRef()
    require(srs is not None and srs.IsProjected() and not srs.IsCompound() and srs.GetAxesCount() == 2
            and srs.GetLinearUnits() == 1, 'CRS', 'Use a two-dimensional projected metre CRS')
    authority = srs.GetAuthorityName(None)
    code = srs.GetAuthorityCode(None) if authority == 'EPSG' else None
    if authority is None:
        matches = {candidate.GetAuthorityCode(None) for candidate, confidence in srs.FindMatches()
                   if confidence == 100 and candidate.GetAuthorityName(None) == 'EPSG'}
        if len(matches) == 1:
            code = matches.pop()
    require(code and re.fullmatch(r'[1-9][0-9]{0,6}', code), 'CRS',
            'Use a projected metre CRS with a declared or uniquely matching EPSG code')
    canonical = osr.SpatialReference()
    require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'Could not resolve the EPSG code')
    canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(srs.IsSame(canonical), 'CRS', 'DEM CRS differs from its EPSG definition')
    return transform, canonical, int(code)


def elevations(data):
    from osgeo import gdal
    import numpy as np

    band = data.GetRasterBand(1)
    require(gdal.GetDataTypeName(band.DataType) in (
        'Byte', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64'),
        'DEM', 'Use a supported scalar DEM')
    require(band.GetScale() in (None, 1) and band.GetOffset() in (None, 0),
            'UNITS', 'Use stored metre elevations without a scale or offset')
    require(band.GetUnitType().strip().lower() in ('', 'm', 'meter', 'meters', 'metre', 'metres'),
            'UNITS', 'Elevation band unit conflicts with the metre declaration')
    height = band.ReadAsArray(buf_type=gdal.GDT_Float64)
    valid = np.isfinite(height)
    nodata = band.GetNoDataValue()
    if nodata is not None and math.isfinite(nodata):
        valid &= height != nodata
    if band.GetMaskFlags() != gdal.GMF_ALL_VALID:
        valid &= band.GetMaskBand().ReadAsArray() != 0
    require(valid.any(), 'NO_DATA', 'DEM has no valid elevation')
    return height, valid


def quality_check(directions, accumulation, affected, exposed, valid, conditioned):
    import numpy as np

    # Check the published graph recurrence independently of PySheds:
    # each valid cell has one contribution plus all incoming counts.
    expected = valid.astype('uint64')
    expected_affected = exposed.copy()
    height, width = valid.shape
    for code, (dy, dx) in zip(CODES, OFFSETS):
        y, x = np.where(directions == code)
        target_y, target_x = y + dy, x + dx
        require(np.all((target_y >= 0) & (target_y < height) & (target_x >= 0) & (target_x < width)),
                'QC', 'A direction points beyond the grid')
        target = target_y, target_x
        require(np.all(valid[target]) and np.all(conditioned[target] < conditioned[y, x]),
                'QC', 'A direction enters NoData or has no conditioned downslope')
        np.add.at(expected, target, accumulation[y, x])
        np.logical_or.at(expected_affected, target, affected[y, x])
    require(np.array_equal(expected, accumulation) and np.array_equal(expected_affected, affected),
            'QC', 'Accumulation or boundary flags disagree with the D8 directions')


def calculate(height, valid, transform, epsg, flat_epsilon):
    from affine import Affine
    import numpy as np
    from pyproj import CRS
    from pysheds.grid import Grid
    from pysheds.sview import Raster, ViewFinder

    floor, ceiling = float(height[valid].min()), float(height[valid].max())
    require(floor < ceiling, 'NO_RELIEF', 'An entirely flat DEM has no supported routing')
    # A finite, high sentinel keeps masked neighbors out of flat resolution.
    sentinel = float(np.nextafter(ceiling, np.inf))
    require(math.isfinite(sentinel) and sentinel + 1 > sentinel and math.isfinite(ceiling - floor),
            'DEM', 'Elevation range is outside the supported numeric domain')
    prepared = height.copy()
    prepared[~valid] = sentinel
    view = ViewFinder(affine=Affine.from_gdal(*transform), shape=height.shape, nodata=sentinel,
                      mask=valid, crs=CRS.from_epsg(epsg))
    grid = Grid(view)
    pits_filled = grid.fill_pits(Raster(prepared, view), nodata_out=sentinel)
    filled = grid.fill_depressions(pits_filled, nodata_out=sentinel)
    require(np.all(np.isfinite(filled[valid])) and np.all(filled[valid] >= height[valid])
            and np.all(filled[~valid] == sentinel), 'QC', 'Filling lowered terrain or changed the mask')
    conditioned = grid.resolve_flats(filled, nodata_out=sentinel, eps=flat_epsilon, max_iter=FLAT_ITERATIONS)
    require(np.all(np.isfinite(conditioned[valid])) and np.all(conditioned[valid] != sentinel),
            'QC', 'Conditioning produced invalid elevations')
    raw = np.asarray(grid.flowdir(conditioned, routing='d8', dirmap=CODES, flats=-1, pits=-2, nodata_out=255)).copy()
    exposed = valid & ~np.lib.stride_tricks.sliding_window_view(np.pad(valid, 1), (3, 3)).all(axis=(-2, -1))
    terminals = valid & np.isin(raw, (-1, -2))
    require(not np.any(terminals & ~exposed) and np.all(np.isin(raw[valid & ~terminals], CODES))
            and np.all(raw[~valid] == 255), 'UNRESOLVED_FLOW', 'Conditioning left an unresolved interior cell or unsupported direction')
    raw[terminals] = 0
    directions = raw.astype('uint8')
    flow_view = ViewFinder(affine=view.affine, shape=view.shape, nodata=255, mask=valid, crs=view.crs)
    weight_view = ViewFinder(affine=view.affine, shape=view.shape, nodata=0, mask=valid, crs=view.crs)
    values = np.asarray(grid.accumulation(Raster(raw.copy(), flow_view), dirmap=CODES, nodata_out=0))
    weights = Raster(exposed.astype('float64'), weight_view)
    boundary_inputs = np.asarray(grid.accumulation(Raster(raw.copy(), flow_view), weights=weights, dirmap=CODES, nodata_out=0))
    require(np.all(np.isfinite(values)) and np.all(values == np.rint(values)) and np.all(values[~valid] == 0)
            and np.all((values[valid] >= 1) & (values[valid] <= int(valid.sum()))),
            'QC', 'Accumulation is outside the count domain')
    require(np.all(np.isfinite(boundary_inputs)) and np.all(boundary_inputs == np.rint(boundary_inputs))
            and np.all((boundary_inputs >= 0) & (boundary_inputs <= values)),
            'QC', 'Boundary contribution is outside the count domain')
    counts = values.astype('uint32')
    affected = boundary_inputs > 0
    quality_check(directions, counts, affected, exposed, valid, conditioned)
    flags = (terminals.astype('uint8') + 2 * affected.astype('uint8'))
    flags[~valid] = 255
    qc = {
        'status': 'PASSED', 'readbackPassed': True, 'validCells': int(valid.sum()),
        'filledCells': int(np.count_nonzero(filled[valid] > height[valid])),
        'flatAdjustedCells': int(np.count_nonzero(conditioned[valid] != filled[valid])),
        'outletCells': int(terminals.sum()), 'potentiallyTruncatedCells': int(affected.sum()),
    }
    require(int(counts[terminals].sum()) == int(valid.sum()), 'QC', 'Outlet mass balance failed')
    return (directions, counts, flags, qc, np.where(valid, filled, np.nan),
            np.where(valid, conditioned, np.nan))


def write_tiff(path, pixels, transform, srs, valid, nodata, dtype):
    from osgeo import gdal
    import numpy as np

    rows, columns = pixels.shape
    with gdal.GetDriverByName('GTiff').Create(str(path), columns, rows, 1, dtype,
                                             options=['TILED=YES', 'COMPRESS=DEFLATE']) as data:
        data.SetGeoTransform(transform)
        data.SetSpatialRef(srs)
        band = data.GetRasterBand(1)
        band.SetNoDataValue(nodata)
        band.WriteArray(pixels)
    with local_tiff(path) as data:
        actual_srs = data.GetSpatialRef()
        require((data.RasterXSize, data.RasterYSize, data.RasterCount) == (columns, rows, 1)
                and data.GetGeoTransform() == transform and actual_srs is not None and actual_srs.IsSame(srs),
                'QC', 'An output grid or CRS changed')
        band = data.GetRasterBand(1)
        readback = band.ReadAsArray()
        require(band.DataType == dtype and np.array_equal(band.GetNoDataValue(), nodata, equal_nan=True)
                and np.array_equal(readback, pixels, equal_nan=True)
                and np.array_equal(band.GetMaskBand().ReadAsArray() != 0, valid),
                'QC', 'Output values or mask changed during GeoTIFF readback')
        return readback


def boundary_counts(flags):
    """Partition flagged cells by grid position, excluding NoData even when its flag bits are set."""
    import numpy as np

    affected = (flags != 255) & ((flags & 2) != 0)
    total = int(np.count_nonzero(affected))
    interior = int(np.count_nonzero(affected[1:-1, 1:-1]))
    return {'potentiallyTruncatedCells': total, 'edgeCells': total - interior, 'interiorCells': interior}


def file_entry(path, exposed_path, media_type, remaining):
    size = path.stat().st_size
    require(0 < size <= remaining, 'OUTPUT_LIMIT', 'The bundle exceeds maxOutputBytes')
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    return {'path': exposed_path, 'sha256': digest, 'sizeBytes': size, 'mediaType': media_type}


def execute(job, temp, versions):
    from osgeo import gdal

    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL and isinstance(args, dict) and set(args) == {'dem', 'output_dir', 'vertical_unit_to_metre'},
            'INPUT', 'Unexpected terrainflow parameters')
    require(type(args['vertical_unit_to_metre']) in (int, float) and args['vertical_unit_to_metre'] == 1,
            'UNITS', 'Declare stored metre elevations')
    flat_epsilon = job['flatEpsilonMetres']
    require(type(flat_epsilon) in (int, float) and 1e-8 <= flat_epsilon <= 1e-5,
            'CONTRACT', 'Flat resolution increment is outside its deployment bounds')
    dem = input_path(args['dem'])
    output = output_name(args['output_dir'])
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        require(not exists(root, output), 'OUTPUT_EXISTS', 'Choose a new output directory')
        source = Snapshot(root, dem, temp / 'dem.tif', limits['maxFileBytes'])
        with local_tiff(source.destination) as data:
            transform, srs, epsg = dem_grid(data, limits['maxCells'])
            height, valid = elevations(data)
        direction, accumulation, flags, qc, filled, conditioned = calculate(height, valid, transform, epsg, flat_epsilon)
        specs = [
            ('filled', 'filled.tif', filled, float('nan'), gdal.GDT_Float64),
            ('conditioned', 'conditioned.tif', conditioned, float('nan'), gdal.GDT_Float64),
            ('direction', 'direction.tif', direction, 255, gdal.GDT_Byte),
            ('accumulation', 'accumulation.tif', accumulation, 0, gdal.GDT_UInt32),
            ('boundaryFlags', 'boundary-flags.tif', flags, 255, gdal.GDT_Byte),
        ]
        artifacts = {}
        remaining = limits['maxOutputBytes']
        for role, name, values, nodata, dtype in specs:
            path = temp / name
            readback = write_tiff(path, values, transform, srs, valid, nodata, dtype)
            if role == 'boundaryFlags':
                qc.update(boundary_counts(readback))
            del readback
            artifacts[role] = file_entry(path, f'{output}/{name}', 'image/tiff', remaining)
            remaining -= artifacts[role]['sizeBytes']
        manifest = {
            'schema_id': 'hydro-flow-bundle', 'schema_version': 1,
            'producer': 'gis-hydro-terrainflow', 'pluginVersion': '1.1.0',
            'artifacts': {key: {**value, 'path': Path(value['path']).name} for key, value in artifacts.items()},
            'source': source.receipt, 'backend': versions,
            'grid': {'width': int(valid.shape[1]), 'height': int(valid.shape[0]), 'crs': f'EPSG:{epsg}',
                     'geotransform': list(transform), 'horizontalUnit': 'metre', 'verticalUnit': 'metre'},
            'routing': 'd8', 'direction_encoding': dict(zip(COMPASS, CODES)),
            'outlet_code': 0, 'direction_nodata': 255, 'accumulation_unit': 'cells', 'includes_self': True,
            'accumulation_nodata': 0, 'boundary_flags_nodata': 255,
            'boundary_flags': {'1': 'terminal at grid or NoData boundary',
                               '2': 'cell or upstream contributor touches grid or NoData boundary'},
            'conditioning': {'method': ['fill_pits', 'fill_depressions', 'resolve_flats'],
                             'flat_epsilon_metres': flat_epsilon, 'flat_max_iterations': FLAT_ITERATIONS,
                             'nodata_policy': 'preserve_excluded_cells'},
            'qc': qc,
        }
        path = temp / 'manifest.json'
        path.write_text(json.dumps(manifest, ensure_ascii=True, allow_nan=False, indent=2) + '\n', encoding='utf-8')
        manifest_entry = file_entry(path, f'{output}/manifest.json', 'application/json', remaining)
        publish_bundle(job, root, output, temp, source, [*artifacts.values(), manifest_entry])
        return {'success': True, 'tool': TOOL, **job['context'], 'plugin': 'gis-hydro-terrainflow', 'pluginVersion': '1.1.0',
                'source': source.receipt, 'output': manifest_entry, 'artifacts': artifacts, 'qc': qc,
                'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    os.environ['NUMBA_DISABLE_JIT'] = '1'
    try:
        deny_network()
        from osgeo import gdal, osr
        import numpy as np
        import pysheds
        import numba
        from pysheds.grid import Grid
        from pysheds.sview import Raster, ViewFinder
    except (ImportError, RuntimeError, OSError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configure Linux Python with GDAL, PySheds and libseccomp') from error
    gdal_version = gdal.VersionInfo('RELEASE_NAME')
    require(numba.config.DISABLE_JIT == 1, 'BACKEND_VERSION', 'Disable Numba JIT in the worker')
    require(pysheds.__version__ == job['pyshedsVersion'] == '0.5' and np.__version__ == '2.3.5'
            and gdal_version == job['gdalVersion'], 'BACKEND_VERSION', 'Installed PySheds, NumPy or GDAL version differs from the deployment')
    gdal.UseExceptions()
    osr.UseExceptions()
    for key, value in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_NUM_THREADS': '1',
                       'GEOREF_SOURCES': 'INTERNAL', 'GTIFF_SRS_SOURCE': 'GEOKEYS', 'PROJ_NETWORK': 'OFF'}.items():
        gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    return execute(job, Path.cwd(), {'name': 'PySheds', 'pyshedsVersion': pysheds.__version__, 'gdalVersion': gdal_version,
                                     'numpyVersion': np.__version__, 'numbaVersion': importlib.metadata.version('numba'),
                                     'executionMode': 'python', 'jit': False})


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job')
        with open(sys.argv[2], 'rb') as file:
            data = file.read(65537)
        require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
        result = run(json.loads(data))
    except Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError):
        result = {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Worker resource limit exceeded'}
    except FileNotFoundError:
        result = {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or an authorized directory is missing'}
    except (RuntimeError, ValueError, OSError):
        result = {'success': False, 'code': 'BACKEND_FAILED', 'message': 'PySheds failed to produce a complete D8 bundle'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
