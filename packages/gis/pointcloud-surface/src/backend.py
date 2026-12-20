"""Fixed DSM max-grid recipe using PDAL writers.gdal and GDAL read-back QC."""
import hashlib, json, math, os, re, shutil, stat, subprocess, sys, tempfile
from pathlib import Path

NO_DATA = -9999.0
PLUGIN = 'gis-pointcloud-surface'
VERSION = '0.1.0'
NAME = re.compile(r'[A-Za-z0-9_. -]+$')


class Refusal(Exception):
    def __init__(self, code, message): self.code, self.message = code, message


def refuse(code, message): raise Refusal(code, message)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''): h.update(chunk)
    return h.hexdigest()


def safe_rel(value, suffixes):
    if not isinstance(value, str) or not 0 < len(value) <= 1024 or value.startswith('/') or '\\' in value or ':' in value or '\x00' in value: refuse('PATH_DENIED', 'Use a workspace-relative POSIX path')
    parts = value.split('/')
    if any(not part or part in ('.', '..') or not NAME.fullmatch(part) for part in parts): refuse('PATH_DENIED', 'Path traversal and unsafe names are not allowed')
    if not value.lower().endswith(suffixes): refuse('FORMAT_UNSUPPORTED', f'Expected one of {suffixes}')
    return parts


def dir_fd_for(root, parts):
    current = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
            os.close(current); current = child
        return current
    except Exception:
        os.close(current); raise


def existing_path(root, parts):
    parent = dir_fd_for(root, parts[:-1]) if len(parts) > 1 else os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            os.close(fd)
            refuse('PATH_DENIED', 'Input must be a regular file without links')
        return fd, info
    except FileNotFoundError as error: raise Refusal('NOT_FOUND', 'Input point cloud does not exist') from error
    finally: os.close(parent)


def ensure_parent(root, parts):
    if len(parts) == 1: return os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    return dir_fd_for(root, parts[:-1])


def finite_number(value, name):
    if type(value) not in (int, float) or not math.isfinite(value): refuse('INVALID_ARGUMENT', f'{name} must be finite')
    return float(value)


def validate(req, limits):
    required = {'operation', 'input', 'output', 'crs', 'bounds', 'resolution', 'radius'}
    if not isinstance(req, dict) or set(req) != required or req['operation'] != 'dsm': refuse('INVALID_ARGUMENT', 'Only the dsm operation is enabled in this release')
    input_parts = safe_rel(req['input'], ('.las', '.laz')); output_parts = safe_rel(req['output'], ('.tif', '.tiff'))
    crs = req['crs'];
    if not isinstance(crs, str) or not re.fullmatch(r'EPSG:[1-9][0-9]{0,7}', crs): refuse('CRS_UNVERIFIED', 'Use an explicit EPSG projected CRS')
    bounds = req['bounds']
    if not isinstance(bounds, list) or len(bounds) != 4: refuse('INVALID_ARGUMENT', 'bounds must be [xmin,ymin,xmax,ymax]')
    bounds = [finite_number(v, 'bounds') for v in bounds]
    if not bounds[0] < bounds[2] or not bounds[1] < bounds[3]: refuse('INVALID_ARGUMENT', 'bounds must be strictly increasing')
    resolution, radius = finite_number(req['resolution'], 'resolution'), finite_number(req['radius'], 'radius')
    if resolution <= 0 or radius <= 0: refuse('INVALID_ARGUMENT', 'resolution and radius must be positive')
    cells = [(bounds[2] - bounds[0]) / resolution, (bounds[3] - bounds[1]) / resolution]
    if not all(math.isfinite(v) and 0.5 <= v <= limits['maxCells'] for v in cells):
        refuse('RESOURCE_LIMIT', 'Output grid exceeds maxCells or has subcell bounds')
    width, height = map(round, cells)
    if width * height > limits['maxCells']: refuse('RESOURCE_LIMIT', 'Output grid exceeds maxCells')
    if abs(bounds[2] - (bounds[0] + width * resolution)) > 1e-9 or abs(bounds[3] - (bounds[1] + height * resolution)) > 1e-9:
        refuse('INVALID_ARGUMENT', 'DSM extent must span whole cells at the requested resolution')
    return input_parts, output_parts, crs, bounds, resolution, radius, width, height


def subprocess_env(private=None):
    """Keep the host's loader/plugin paths while constraining runtime behavior."""
    env = dict(os.environ)
    env.update({'PATH': '/usr/bin', 'LC_ALL': 'C', 'PROJ_NETWORK': 'OFF', 'OMP_NUM_THREADS': '1'})
    if private is not None:
        env.update({'HOME': str(private), 'TMPDIR': str(private), 'XDG_CACHE_HOME': str(private)})
    # Never allow a caller to inject a pipeline or driver search path.  The
    # fixed pipeline below selects the only PDAL stages this plugin exposes.
    env.pop('PDAL_DRIVER_PATH', None)
    env['GDAL_DRIVER_PATH'] = 'disable'
    env['GDAL_PAM_ENABLED'] = 'NO'
    env['GDAL_CONFIG_FILE'] = '/dev/null'
    return env


def point_summary(pdal, source, target):
    result = subprocess.run([pdal, 'info', '--summary', str(source)], capture_output=True, text=True,
                            timeout=60, check=False, env=subprocess_env())
    if result.returncode != 0: refuse('FORMAT_UNSUPPORTED', 'PDAL could not read the LAS or LAZ header')
    try:
        summary = json.loads(result.stdout)['summary']
        count = summary['num_points']
        dimensions = set(part.strip() for part in summary['dimensions'].split(','))
        srs = summary.get('srs', {})
        embedded = srs.get('wkt', None if srs else '')
    except (KeyError, TypeError, AttributeError, ValueError) as error:
        raise Refusal('FORMAT_UNSUPPORTED', 'PDAL returned incomplete point schema') from error
    if type(count) is not int or not 0 < count <= 10_000_000:
        refuse('RESOURCE_LIMIT', 'Point count is outside the configured surface budget')
    if not {'X', 'Y', 'Z'} <= dimensions:
        refuse('FORMAT_UNSUPPORTED', 'The point cloud must contain X, Y and Z')
    return count, check_source_crs(embedded, target)


def check_source_crs(embedded, target):
    if embedded == '':
        return 'CALLER_DECLARED'
    from osgeo import osr
    source = osr.SpatialReference()
    if not isinstance(embedded, str) or source.ImportFromWkt(embedded) != 0:
        refuse('CRS_UNVERIFIED', 'Embedded LAS CRS is invalid')
    source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if not source.IsSame(target):
        refuse('CRS_MISMATCH', 'Embedded LAS CRS differs from the declared projected metre CRS')
    return 'EMBEDDED_MATCH'


def point_info(pdal, source, count):
    result = subprocess.run([pdal, 'info', '--stats', '--dimensions', 'X,Y,Z', str(source)], capture_output=True, text=True, timeout=60, check=False, env=subprocess_env())
    if result.returncode != 0: refuse('FORMAT_UNSUPPORTED', 'PDAL could not inspect the point cloud')
    try:
        stats = json.loads(result.stdout)['stats']
        axes = {entry['name']: entry for entry in stats['statistic']}
        if any(axes[axis]['count'] != count for axis in 'XYZ'):
            refuse('FORMAT_UNSUPPORTED', 'XYZ record counts differ from the LAS header')
        low = [float(axes[axis]['minimum']) for axis in 'XYZ']
        high = [float(axes[axis]['maximum']) for axis in 'XYZ']
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error: raise Refusal('FORMAT_UNSUPPORTED', 'PDAL returned incomplete point-cloud metadata') from error
    if not all(map(math.isfinite, low + high)) or any(a > b for a, b in zip(low, high)):
        refuse('FORMAT_UNSUPPORTED', 'Point-cloud bounds must be finite and ordered')
    # Reserve the full Float32 rounding interval of the fixed NoData value.
    if low[2] <= NO_DATA + 2**-11 and high[2] >= NO_DATA - 2**-11:
        refuse('NODATA_COLLISION', 'The source Z range overlaps the fixed Float32 NoData value')
    return {'path': source.name, 'sha256': digest(source), 'sizeBytes': source.stat().st_size,
            'pointCount': count, 'bounds': [*low[:2], *high[:2]]}, (low[2], high[2])


def projected_crs(crs):
    from osgeo import osr
    match = re.fullmatch(r'EPSG:([1-9][0-9]{0,7})', crs); srs = osr.SpatialReference();
    if (not match or srs.ImportFromEPSG(int(match.group(1))) != 0 or not srs.IsProjected()
            or srs.IsCompound() or srs.GetAxesCount() != 2 or srs.GetLinearUnits() != 1):
        refuse('CRS_UNVERIFIED', 'CRS must be a projected 2D metre CRS')
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return srs


def run_pdal(pdal, source, output, crs, bounds, resolution, radius, width, height, private, timeout):
    env = subprocess_env(private)
    pipeline = {'pipeline': [
        {'type': 'readers.las', 'filename': str(source)},
        {'type': 'writers.gdal', 'filename': str(output), 'resolution': resolution, 'radius': radius, 'output_type': 'max', 'data_type': 'float32', 'nodata': NO_DATA, 'window_size': 0, 'origin_x': bounds[0], 'origin_y': bounds[1], 'width': width, 'height': height, 'override_srs': crs, 'gdaldriver': 'GTiff', 'gdalopts': 'TILED=YES,COMPRESS=DEFLATE'}
    ]}
    result = subprocess.run([pdal, 'pipeline', '--stdin'], input=json.dumps(pipeline), text=True, capture_output=True, cwd=private, env=env, timeout=timeout, check=False)
    if result.returncode != 0: refuse('PROCESS_FAILED', 'PDAL writers.gdal failed for the fixed DSM recipe')
    if not output.is_file(): refuse('OUTPUT_QC_FAILED', 'PDAL did not publish the DSM GeoTIFF')


def qc_output(path, crs, bounds, resolution, width, height, max_bytes, z_range):
    from osgeo import gdal
    import numpy as np
    if not 0 < path.stat().st_size <= max_bytes: refuse('RESOURCE_LIMIT', 'DSM output exceeds maxOutputBytes')
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    if ds is None or ds.RasterCount != 1 or ds.RasterXSize != width or ds.RasterYSize != height or ds.GetFileList() != [str(path)]: refuse('OUTPUT_QC_FAILED', 'DSM is not a single self-contained GeoTIFF with the requested grid')
    gt = ds.GetGeoTransform(can_return_null=True); expected = (bounds[0], resolution, 0.0, bounds[1] + height * resolution, 0.0, -resolution)
    if gt is None or any(not math.isclose(a, b, rel_tol=0, abs_tol=1e-9) for a, b in zip(gt, expected)): refuse('OUTPUT_QC_FAILED', 'DSM geotransform does not match the requested grid')
    srs = ds.GetSpatialRef(); expected_srs = projected_crs(crs)
    if srs is not None: srs.SetAxisMappingStrategy(expected_srs.GetAxisMappingStrategy())
    if srs is None or not srs.IsSame(expected_srs): refuse('OUTPUT_QC_FAILED', 'DSM CRS does not match the declared projected CRS')
    band = ds.GetRasterBand(1); nodata = band.GetNoDataValue();
    if band.DataType != gdal.GDT_Float32 or nodata != NO_DATA:
        refuse('OUTPUT_QC_FAILED', 'DSM must use Float32 and the fixed NoData value')
    valid_cells = 0
    with np.errstate(over='ignore'):
        low, high = map(np.float32, z_range)
    if not np.isfinite([low, high]).all():
        refuse('OUTPUT_QC_FAILED', 'Source elevations exceed Float32')
    for row in range(0, height, 128):
        rows = min(128, height - row)
        values = band.ReadAsArray(0, row, width, rows)
        if values is None or values.shape != (rows, width):
            refuse('OUTPUT_QC_FAILED', 'DSM window could not be read back')
        valid = values[values != NO_DATA]
        if valid.size and (not np.isfinite(valid).all() or valid.min() < low or valid.max() > high):
            refuse('OUTPUT_QC_FAILED', 'DSM cell values fall outside the observed source Z range')
        valid_cells += valid.size
    if not valid_cells: refuse('OUTPUT_QC_FAILED', 'DSM contains no valid cells')
    width, height, resolution = ds.RasterXSize, ds.RasterYSize, float(gt[1])
    extent = [gt[0], gt[3] + height * gt[5], gt[0] + width * gt[1], gt[3]]
    ds = None
    return {'width': width, 'height': height, 'crs': crs, 'resolution': resolution, 'bounds': extent, 'nodata': NO_DATA}, valid_cells, width * height - valid_cells


def publish(root, parts, staged):
    parent = ensure_parent(root, parts)
    try:
        fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        with os.fdopen(fd, 'wb') as out, staged.open('rb') as source:
            shutil.copyfileobj(source, out, 1024 * 1024); out.flush(); os.fsync(out.fileno())
    except FileExistsError as error: raise Refusal('OUTPUT_EXISTS', 'Choose a new output filename') from error
    finally: os.close(parent)


def main(job):
    req = job['request']; limits = job['limits']; root = Path(job['root'])
    input_parts, output_parts, crs, bounds, resolution, radius, width, height = validate(req, limits)
    target = projected_crs(crs)
    with tempfile.TemporaryDirectory(prefix='pointcloud-surface-') as private:
        return execute(job, root, Path(private), input_parts, output_parts, target, bounds, resolution, radius, width, height)


def execute(job, root, private, input_parts, output_parts, target, bounds, resolution, radius, width, height):
    req, limits, crs = job['request'], job['limits'], job['request']['crs']
    in_fd, before = existing_path(root, input_parts)
    source = root.joinpath(*input_parts)
    source_copy = private / ('input' + source.suffix.lower())
    with os.fdopen(in_fd, 'rb') as original:
        if not 0 < before.st_size <= limits['maxFileBytes']: refuse('RESOURCE_LIMIT', 'Input exceeds maxFileBytes or is empty')
        with source_copy.open('xb') as copy:
            remaining = before.st_size
            while remaining:
                block = original.read(min(remaining, 1024 * 1024))
                if not block: refuse('INPUT_CHANGED', 'Input ended before its declared size')
                copy.write(block)
                remaining -= len(block)
        after = os.fstat(original.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            refuse('INPUT_CHANGED', 'Input changed while being staged')
    version = subprocess.run([job['pdalBinary'], '--version'], capture_output=True, text=True, timeout=10, env=subprocess_env())
    if version.returncode or not re.search(r'(?m)^pdal ' + re.escape(job['pdalVersion']) + r' \(git-version: Release\)\s*$', version.stdout):
        refuse('BACKEND_UNAVAILABLE', 'PDAL does not match the configured release')
    count, crs_evidence = point_summary(job['pdalBinary'], source_copy, target)
    info, z_range = point_info(job['pdalBinary'], source_copy, count)
    info.update(path=req['input'], crs=crs, crsEvidence=crs_evidence)
    staged = private / 'dsm.tif'; run_pdal(job['pdalBinary'], source_copy, staged, crs, bounds, resolution, radius, width, height, private, limits['timeoutMs'])
    grid, valid_cells, nodata_cells = qc_output(staged, crs, bounds, resolution, width, height, limits['maxOutputBytes'], z_range)
    if digest(source) != info['sha256'] or source.stat().st_size != info['sizeBytes']: refuse('INPUT_CHANGED', 'Input changed during DSM generation')
    output_path = root.joinpath(*output_parts); publish(root, output_parts, staged); output_hash = digest(output_path)
    return {'success': True, 'tool': 'pointcloud.surface', 'sessionId': job['identity']['sessionId'], 'callId': job['identity']['callId'], 'plugin': PLUGIN, 'pluginVersion': VERSION, 'scientificValidation': 'UNVERIFIED', 'operation': 'dsm', 'input': info, 'output': {'path': req['output'], 'sha256': output_hash, 'sizeBytes': output_path.stat().st_size, 'mediaType': 'image/tiff'}, 'grid': grid, 'qc': {'status': 'PASSED', 'readbackPassed': True, 'validCells': valid_cells, 'nodataCells': nodata_cells}, 'backend': {'name': 'PDAL', 'version': job['pdalVersion'], 'algorithm': 'writers.gdal:max'}, 'warnings': ['DSM is the maximum Z observed within the fixed radius; it is not a scientific canopy or terrain certification.', 'DTM and CHM recipes are not enabled in this first slice.'], 'execution': {'state': 'completed', 'exitCode': 0}}


def cli():
    try:
        if len(sys.argv) != 3 or sys.argv[1] != '--job': refuse('CONTRACT', 'Expected --job <absolute path>')
        job_path = Path(sys.argv[2]);
        if not job_path.is_absolute() or job_path.stat().st_size > 65536: refuse('CONTRACT', 'Invalid private job file')
        print(json.dumps(main(json.loads(job_path.read_bytes())), ensure_ascii=True, allow_nan=False, separators=(',', ':')))
    except Refusal as error:
        print(json.dumps({'success': False, 'code': error.code, 'message': error.message}, ensure_ascii=True, separators=(',', ':')))
    except (FileNotFoundError, PermissionError) as error:
        print(json.dumps({'success': False, 'code': 'NOT_FOUND', 'message': type(error).__name__}, separators=(',', ':')))
    except Exception as error:
        print(json.dumps({'success': False, 'code': 'BACKEND_FAILED', 'message': type(error).__name__}, separators=(',', ':')))


if __name__ == '__main__': cli()
