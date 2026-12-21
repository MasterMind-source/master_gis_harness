"""Run a bounded GRASS r.lake static connected water-level scenario."""
from collections import deque
from contextlib import ExitStack
import hashlib
import json
import math
import os
import re
import resource
import subprocess
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, require, workspace
from publication import publish_bundle
from runtime import deny_network
TOOL = 'hydro.flood_scenario'
PLUGIN = 'gis-hydro-flood'
MAX_CELLS = 4096 ** 2
GRASS_VERSION = '8.4.1'
METHOD = f'GRASS r.lake {GRASS_VERSION}'


def finite(value, code, message):
    require(type(value) in (int, float) and math.isfinite(value), code, message)


def declared_text(value):
    return isinstance(value, str) and 0 < len(value) <= 240 and value == value.strip() and value.isprintable()


def path_value(value):
    require(isinstance(value, str) and 0 < len(value) <= 1024 and value.lower().endswith('.tif')
            and all(ord(char) >= 32 and char not in '\\:|\x7f' for char in value)
            and all(part not in ('', '.', '..') and len(os.fsencode(part)) <= 255 for part in value.split('/')),
            'PATH', 'Use a workspace-relative GeoTIFF path')
    return value


def output_name(value):
    require(isinstance(value, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}', value),
            'PATH', 'Use a new ASCII output directory name')
    return value


def local_tiff(path):
    from osgeo import gdal

    dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(dataset is not None and dataset.GetDriver().ShortName == 'GTiff' and dataset.GetFileList() == [str(path)],
            'DRIVER', 'Expected a self-contained GeoTIFF')
    return dataset


def named_datum(value):
    return declared_text(value) and value.lower() not in ('unknown', 'unspecified', 'none', 'n/a')


def read_dem(path, max_cells, vertical_datum=None):
    from osgeo import gdal, osr
    import numpy as np

    require(named_datum(vertical_datum), 'VERTICAL_DATUM_UNRESOLVED', 'Declare a named vertical datum')
    require(type(max_cells) is int and 0 < max_cells <= MAX_CELLS, 'GRID', 'Invalid DEM cell budget')
    with local_tiff(path) as dataset:
        width, height = dataset.RasterXSize, dataset.RasterYSize
        require(dataset.RasterCount == 1 and width >= 3 and height >= 3 and width * height <= max_cells,
                'GRID', 'DEM grid is outside the supported domain')
        gt = dataset.GetGeoTransform(can_return_null=True)
        require(gt is not None and all(map(math.isfinite, gt)) and gt[1] > 0
                and gt[5] == -gt[1] and gt[2] == gt[4] == 0, 'GRID', 'Use a north-up square-pixel grid')
        east, south = gt[0] + width * gt[1], gt[3] + height * gt[5]
        pixel_area = gt[1] * gt[1]
        require(math.isfinite(east) and math.isfinite(south) and math.isfinite(pixel_area)
                and east > gt[0] and south < gt[3] and pixel_area > 0, 'GRID', 'DEM bounds or pixel area are invalid')
        srs = dataset.GetSpatialRef()
        code = srs.GetAuthorityCode(None) if srs and srs.GetAuthorityName(None) == 'EPSG' else None
        require(srs is not None and srs.IsProjected() and not srs.IsCompound() and srs.GetAxesCount() == 2
                and code is not None and re.fullmatch(r'[1-9][0-9]{0,6}', code) and srs.GetLinearUnits() == 1,
                'CRS', 'Use a two-dimensional projected metre EPSG CRS')
        canonical = osr.SpatialReference()
        require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'Could not resolve the DEM EPSG code')
        canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        require(srs.IsSame(canonical), 'CRS', 'DEM CRS differs from its EPSG definition')
        band = dataset.GetRasterBand(1)
        require(gdal.GetDataTypeName(band.DataType) in (
                    'Byte', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64'),
                'UNITS', 'Use a scalar elevation band')
        require(band.GetScale() in (None, 1) and band.GetOffset() in (None, 0)
                and band.GetUnitType().strip().lower() in ('', 'm', 'meter', 'meters', 'metre', 'metres'),
                'UNITS', 'DEM elevations must be stored directly in metres')
        declared = dataset.GetMetadataItem('VERTICAL_DATUM')
        require(declared is None or declared == vertical_datum,
                'VERTICAL_DATUM_UNRESOLVED', 'DEM vertical datum differs from the declared reference')
        arr = band.ReadAsArray(buf_type=gdal.GDT_Float64)
        valid = band.GetMaskBand().ReadAsArray() != 0
        nodata = band.GetNoDataValue()
        if nodata is not None:
            valid &= ~np.isnan(arr) if math.isnan(nodata) else arr != nodata
        require(np.isfinite(arr[valid]).all(), 'NO_DATA', 'Valid elevations must be finite')
        require(valid.any(), 'NO_DATA', 'DEM has no valid cells')
    return arr, valid, gt, canonical, int(code)


def connected_below(elevations, valid, level, row, col):
    """Find the exact eight-connected below-level component from a valid seed."""
    import numpy as np

    below = valid & (elevations < level)
    wet = np.zeros_like(valid)
    require(below[row, col], 'SEED_OUTSIDE_VALID_DOMAIN', 'Seed elevation must be below the target water level')
    wet[row, col] = True
    queue = deque([(row, col)])
    boundary = False
    height, width = valid.shape
    while queue:
        y, x = queue.popleft()
        for dy, dx in ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)):
            r, c = y + dy, x + dx
            if not (0 <= r < height and 0 <= c < width) or not valid[r, c]:
                boundary = True
            elif below[r, c] and not wet[r, c]:
                wet[r, c] = True
                queue.append((r, c))
    return wet, boundary


def run_grass(binary,location,args,timeout):
 env={**os.environ,'SHELL':'/bin/bash','GRASS_MESSAGE_FORMAT':'plain','GRASS_OVERWRITE':'1','PROJ_NETWORK':'OFF','GDAL_PAM_ENABLED':'NO','GDAL_DISABLE_READDIR_ON_OPEN':'EMPTY_DIR','HOME':str(location.parent.parent),'TMPDIR':str(location.parent.parent)}
 try: p=subprocess.run([binary,str(location/'PERMANENT'),'--exec',*args],env=env,cwd=str(location.parent.parent),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout,check=False)
 except FileNotFoundError as e: raise Refusal('BACKEND_UNAVAILABLE','GRASS binary is unavailable') from e
 except subprocess.TimeoutExpired as e: raise Refusal('TIMEOUT','GRASS r.lake exceeded the deployment timeout') from e
 require(p.returncode==0,'BACKEND_FAILED','GRASS r.lake failed to produce a complete scenario')

def create_location(binary,location,epsg,source,timeout):
 env={**os.environ,'SHELL':'/bin/bash','GRASS_MESSAGE_FORMAT':'plain','GRASS_OVERWRITE':'1','PROJ_NETWORK':'OFF','GDAL_PAM_ENABLED':'NO','HOME':str(location.parent.parent),'TMPDIR':str(location.parent.parent)}
 try: p=subprocess.run([binary,'-c',f'EPSG:{epsg}',str(location),'--exec','r.in.gdal',f'input={source}','output=dem','--overwrite','--quiet'],env=env,cwd=str(location.parent.parent),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout,check=False)
 except FileNotFoundError as e: raise Refusal('BACKEND_UNAVAILABLE','GRASS binary is unavailable') from e
 except subprocess.TimeoutExpired as e: raise Refusal('TIMEOUT','GRASS import exceeded timeout') from e
 require(p.returncode==0,'BACKEND_FAILED','GRASS could not import the DEM')
 run_grass(binary,location,['g.region','raster=dem','--quiet'],timeout)

def write_tiff(path, array, transform, srs, nodata, dtype, unit=''):
    from osgeo import gdal

    with gdal.GetDriverByName('GTiff').Create(str(path), array.shape[1], array.shape[0], 1, dtype,
                                            options=['TILED=YES', 'COMPRESS=DEFLATE']) as dataset:
        dataset.SetGeoTransform(transform)
        dataset.SetSpatialRef(srs)
        band = dataset.GetRasterBand(1)
        band.SetNoDataValue(nodata)
        band.SetUnitType(unit)
        band.WriteArray(array)


def read_grid(path, shape, transform, srs, dtype=None, nodata=None, unit=None):
    from osgeo import gdal
    import numpy as np

    with local_tiff(path) as dataset:
        actual_crs = dataset.GetSpatialRef()
        require(dataset.RasterCount == 1 and (dataset.RasterYSize, dataset.RasterXSize) == shape
                and dataset.GetGeoTransform(can_return_null=True) == transform
                and actual_crs is not None and actual_crs.IsSame(srs), 'QC_FAILED', 'Flood output grid changed')
        band = dataset.GetRasterBand(1)
        require(dtype is None or (band.DataType == dtype and band.GetNoDataValue() == nodata and band.GetUnitType() == unit),
                'QC_FAILED', 'Flood output datatype, NoData or unit changed')
        values = band.ReadAsArray()
        require(np.isfinite(values).all(), 'QC_FAILED', 'Flood output contains nonfinite cells')
        return values, band.GetMaskBand().ReadAsArray() != 0


def entry(path, exposed, media, remaining):
    size = path.stat().st_size
    require(0 < size <= remaining, 'OUTPUT_LIMIT', 'Flood bundle exceeds maxOutputBytes')
    with path.open('rb') as file:
        return {'path': exposed, 'sha256': hashlib.file_digest(file, 'sha256').hexdigest(),
                'sizeBytes': size, 'mediaType': media}


def execute(job, temp):
    from osgeo import gdal
    import numpy as np

    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL and isinstance(args, dict)
            and set(args) == {'model', 'dem', 'target_water_level', 'vertical_reference', 'seed', 'neighbourhood',
                              'mask_policy', 'output_dir', 'resource_profile'}, 'INPUT_INVALID', 'Unexpected flood parameters')
    require(args['model'] == 'connected_static_water_level' and args['neighbourhood'] == 'eight_connected'
            and args['mask_policy'] == 'preserve_dem_valid_mask' and args['resource_profile'] == 'deployment_default',
            'INPUT_INVALID', 'Unsupported flood scenario contract')
    dem_path = path_value(args['dem'])
    output = output_name(args['output_dir'])
    finite(args['target_water_level'], 'LEVEL_UNIT_MISMATCH', 'Water level must be finite')
    vr = args['vertical_reference']
    require(isinstance(vr, dict) and set(vr) == {'vertical_unit', 'vertical_datum', 'horizontal_crs', 'source_ref'}
            and vr['vertical_unit'] == 'm' and named_datum(vr['vertical_datum'])
            and all(declared_text(vr[key]) for key in ('horizontal_crs', 'source_ref')),
            'VERTICAL_DATUM_UNRESOLVED', 'Declare a named metre vertical reference and source')
    seed = args['seed']
    require(isinstance(seed, dict) and set(seed) == {'x', 'y', 'crs', 'source_ref'}
            and declared_text(seed['crs']) and declared_text(seed['source_ref']), 'SEED_AMBIGUOUS', 'Declare seed CRS and source')
    finite(seed['x'], 'SEED_AMBIGUOUS', 'Seed x must be finite')
    finite(seed['y'], 'SEED_AMBIGUOUS', 'Seed y must be finite')
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        require(not exists(root, output), 'OUTPUT_EXISTS', 'Choose a new output directory')
        source = Snapshot(root, dem_path, temp / 'dem.tif', limits['maxFileBytes'])
        arr, valid, gt, srs, epsg = read_dem(source.destination, limits['maxCells'], vr['vertical_datum'])
        require(vr['horizontal_crs'] == seed['crs'] == f'EPSG:{epsg}', 'GRID_MISMATCH', 'Reference or seed CRS differs from DEM CRS')
        px = gt[1]
        colf = (seed['x'] - gt[0]) / px - 0.5
        rowf = (gt[3] - seed['y']) / px - 0.5
        require(math.isfinite(colf) and math.isfinite(rowf), 'SEED_OUTSIDE_VALID_DOMAIN', 'Seed is outside the DEM grid')
        col, row = round(colf), round(rowf)
        require(abs(colf - col) <= 1e-9 and abs(rowf - row) <= 1e-9,
                'SEED_AMBIGUOUS', 'Seed must be an exact pixel centre')
        require(0 <= row < valid.shape[0] and 0 <= col < valid.shape[1] and valid[row, col],
                'SEED_OUTSIDE_VALID_DOMAIN', 'Seed is outside the valid DEM domain')
        level = args['target_water_level']
        expected_wet, boundary = connected_below(arr, valid, level, row, col)
        with np.errstate(over='ignore', under='ignore'):
            expected_depth = (level - arr[expected_wet]).astype('float32')
        require(np.isfinite(expected_depth).all() and np.all(expected_depth > 0),
                'LEVEL_UNIT_MISMATCH', 'Relative depth exceeds the positive Float32 domain')
        normalized = temp / 'grass-dem.tif'
        arr[~valid] = np.nan
        write_tiff(normalized, arr, gt, srs, float('nan'), gdal.GDT_Float64, 'm')
        del arr
        location = temp / 'grassdb' / 'flood-location'
        location.parent.mkdir(parents=True, exist_ok=True)
        timeout = limits['timeoutMs'] / 1000
        create_location(job['grassBinary'], location, epsg, normalized, timeout)
        raw = temp / 'grass-depth.tif'
        run_grass(job['grassBinary'], location, ['r.lake', 'elevation=dem', f'water_level={level:.17g}',
                  f"coordinates={seed['x']:.17g},{seed['y']:.17g}", 'lake=depth', '--overwrite', '--quiet'], timeout)
        run_grass(job['grassBinary'], location, ['r.out.gdal', '-c', '-m', 'input=depth', f'output={raw}', 'format=GTiff',
                  'type=Float32', 'nodata=-9999', 'createopt=COMPRESS=DEFLATE', '--overwrite', '--quiet'], timeout)
        depth, grass_valid = read_grid(raw, valid.shape, gt, srs)
        wet = grass_valid & (depth > 0)
        require(np.array_equal(wet, expected_wet) and np.array_equal(depth[wet], expected_depth)
                and np.all(~grass_valid | wet | (depth == 0)), 'QC_FAILED', 'GRASS depth or connectivity differs from the DEM control')
        mask_file, depth_file = temp / 'wet-mask.tif', temp / 'depth.tif'
        write_tiff(mask_file, np.where(valid, wet, 255).astype('uint8'), gt, srs, 255, gdal.GDT_Byte)
        write_tiff(depth_file, np.where(wet, depth, -9999).astype('float32'), gt, srs, -9999, gdal.GDT_Float32, 'm')
        del depth, grass_valid, wet
        read_mask, mask_valid = read_grid(mask_file, valid.shape, gt, srs, gdal.GDT_Byte, 255, '')
        read_depth, depth_valid = read_grid(depth_file, valid.shape, gt, srs, gdal.GDT_Float32, -9999, 'm')
        require(np.array_equal(mask_valid, valid) and np.all(read_mask[~valid] == 255)
                and np.array_equal(read_mask[valid], expected_wet[valid])
                and np.array_equal(depth_valid, expected_wet)
                and np.array_equal(read_depth[depth_valid], expected_depth)
                and np.all(read_depth[~depth_valid] == -9999), 'QC_FAILED', 'Published flood grids differ from the DEM control')
        pixel_area = px * px
        wetted = int(depth_valid.sum())
        area = wetted * pixel_area
        require(math.isfinite(area) and area > 0, 'GRID', 'Wetted area is outside the finite metre domain')
        summary = {'validCellCount': int(mask_valid.sum()), 'wettedCellCount': wetted,
                   'wettedAreaM2': area, 'maxDepth': float(read_depth[depth_valid].max()), 'depthUnit': 'm'}
        scenario = {'targetWaterLevel': level, 'verticalUnit': 'm', 'verticalDatum': vr['vertical_datum'],
                    'seedX': seed['x'], 'seedY': seed['y'], 'row': row, 'column': col, 'snapDistancePixel': 0.0,
                    'connectivity': 'eight_connected'}
        qc = {'status': 'PASSED', 'readbackPassed': True, 'gridUnchanged': True, 'wetMaskDomainChecked': True,
              'depthDomainChecked': True, 'seedChecked': True, 'boundaryTruncated': boundary}
        limitations = ['STATIC_LEVEL', 'NO_RUNOFF_OR_FLOW_ROUTING', 'NO_DURATION_OR_VELOCITY', 'DEM_AND_WATER_DATUM_UNVERIFIED']
        grid = {'width': valid.shape[1], 'height': valid.shape[0], 'crs': f'EPSG:{epsg}',
                'geotransform': list(gt), 'pixelAreaM2': pixel_area}
        source_record = {'schema_id': 'hydro-flood-result/1', 'producer': PLUGIN, 'pluginVersion': '1.0.0',
                         'method': METHOD, 'source': source.receipt, 'scenario': scenario, 'grid': grid,
                         'verticalReference': vr, 'seedSourceRef': seed['source_ref'], 'summary': summary,
                         'qc': qc, 'limitations': limitations}
        artifacts = {}
        remaining = limits['maxOutputBytes']
        for role, path in [('wetMask', mask_file), ('relativeDepth', depth_file)]:
            artifacts[role] = entry(path, f'{output}/{path.name}', 'image/tiff', remaining)
            remaining -= artifacts[role]['sizeBytes']
        source_record['rasters'] = dict(artifacts)
        for role, report in [('qc', qc), ('manifest', source_record)]:
            path = temp / f'{role}.json'
            path.write_text(json.dumps(report, ensure_ascii=True, allow_nan=False, indent=2) + '\n')
            require(json.loads(path.read_bytes()) == report, 'QC_FAILED', 'Flood report failed readback')
            artifacts[role] = entry(path, f'{output}/{path.name}', 'application/json', remaining)
            remaining -= artifacts[role]['sizeBytes']
        publish_bundle(job, root, output, temp, source, list(artifacts.values()))
        return {'success': True, 'tool': TOOL, **job['context'], 'plugin': PLUGIN, 'pluginVersion': '1.0.0',
                'method': METHOD, 'model': args['model'], 'source': source.receipt, 'scenario': scenario,
                'outputs': artifacts, 'grid': grid, 'summary': summary, 'qc': qc, 'limitations': limitations,
                'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    try:
        deny_network()
        from osgeo import gdal, osr
        import numpy
    except (ImportError, RuntimeError, OSError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'GDAL, NumPy or Linux network isolation is unavailable') from error
    require(gdal.VersionInfo('RELEASE_NAME') == job['gdalVersion'],
            'BACKEND_VERSION_MISMATCH', 'GDAL version differs from deployment')
    gdal.UseExceptions()
    osr.UseExceptions()
    for key, value in {'PROJ_NETWORK': 'OFF', 'GDAL_PAM_ENABLED': 'NO',
                       'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_NUM_THREADS': '1'}.items():
        gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    try:
        version = subprocess.run([job['grassBinary'], '--config', 'version'], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 timeout=limits['timeoutMs'] / 1000, check=False)
    except FileNotFoundError as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'GRASS binary is unavailable') from error
    require(version.returncode == 0 and version.stdout.strip() == GRASS_VERSION.encode(),
            'BACKEND_VERSION_MISMATCH', f'Use GRASS {GRASS_VERSION}')
    return execute(job, Path.cwd())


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
        result = {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Flood worker resource limit exceeded'}
    except subprocess.TimeoutExpired:
        result = {'success': False, 'code': 'TIMEOUT', 'message': 'Version check exceeded the worker deadline'}
    except FileNotFoundError:
        result = {'success': False, 'code': 'NOT_FOUND', 'message': 'Authorized input missing'}
    except (RuntimeError, ValueError, OSError):
        result = {'success': False, 'code': 'BACKEND_FAILED', 'message': 'GRASS failed to produce a complete static flood result'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
