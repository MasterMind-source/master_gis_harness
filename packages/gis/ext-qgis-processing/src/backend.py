"""Private worker for a fixed, bounded GIS operation."""
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import tempfile
import stat
import subprocess
import sys
from contextlib import contextmanager


class Refusal(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def parts(value, suffixes):
    require(isinstance(value, str) and 0 < len(value) <= 1024, 'PATH_DENIED', 'Use a bounded Session-relative path')
    names = value.split('/')
    require(all(len(n.encode()) <= 255 and n not in {'.', '..'} and re.fullmatch(r'[\w .-]+', n)
                and n.strip() == n for n in names), 'PATH_DENIED', 'Unsafe path components')
    require(Path(names[-1]).suffix.lower() in suffixes, 'FORMAT_UNSUPPORTED', 'Unsupported file extension')
    return names


@contextmanager
def directory(root, names=()):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root, flags)
    try:
        for name in names:
            child = os.open(name, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        yield parent
    finally:
        os.close(parent)


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def snapshot(root, names, maximum):
    with directory(root, names[:-1]) as parent:
        fd = os.open(names[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, 'rb', buffering=0) as source:
            before = os.fstat(fd)
            require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, 'PATH_DENIED', 'Input must be a regular file without links')
            require(0 < before.st_size <= maximum, 'LIMIT_EXCEEDED', 'Input exceeds the byte budget or is empty')
            data = source.read(maximum + 1)
            current = os.stat(names[-1], dir_fd=parent, follow_symlinks=False)
            require(len(data) == before.st_size and identity(before) == identity(os.fstat(fd)) == identity(current),
                    'INPUT_CHANGED', 'Input changed during snapshot')
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def approved_executable(job):
    executable = Path(job['executable'])
    require(executable.is_absolute() and executable.resolve(strict=True) == executable and executable.is_file(),
            'BACKEND_UNAVAILABLE', 'The configured executable is unavailable or is a link')
    with executable.open('rb') as file:
        actual = hashlib.file_digest(file, 'sha256').hexdigest()
    require(actual == job['executableSha256'], 'BACKEND_UNAVAILABLE', 'Approved executable digest did not match')
    return str(executable)


def command(argv, data=None, *, bubblewrap):
    # Only the adapter supplies argv and environment, never the tool caller.
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'HOME': str(Path.cwd()), 'TMPDIR': str(Path.cwd()),
           'XDG_CACHE_HOME': str(Path.cwd()/'cache'), 'XDG_CONFIG_HOME': str(Path.cwd()/'config'),
           'XDG_DATA_HOME': str(Path.cwd()/'data'), 'QT_QPA_PLATFORM': 'offscreen',
           'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'OPENBLAS_NUM_THREADS': '1'}
    limit = 16 * 2**20
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
    sandbox = [bubblewrap, '--die-with-parent', '--unshare-net',
               '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib64', '/lib64',
               '--symlink', 'usr/lib', '/lib', '--proc', '/proc', '--dev', '/dev', '--dir', '/etc',
               '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind-try', '/etc/fonts', '/etc/fonts',
               '--bind', str(Path.cwd()), str(Path.cwd()), '--chdir', str(Path.cwd()), '--']
    with tempfile.TemporaryFile() as stdout:
        result = subprocess.run([*sandbox, *argv], input=data, stdin=subprocess.DEVNULL if data is None else None,
                                stdout=stdout, stderr=subprocess.DEVNULL, env=env, check=False)
        stdout.seek(0)
        payload = stdout.read(1_048_577)
    require(result.returncode == 0 and 0 < len(payload) <= 1_048_576, 'BACKEND_ERROR', 'Approved backend failed or exceeded its response budget')
    return payload


def check_parameters(executable, version, bubblewrap):
    cli = [executable, '--json', '--skip-loading-plugins', '--no-python']
    help_json = json.loads(command([*cli, 'help', 'native:centroids'], bubblewrap=bubblewrap))
    spec = {key: value['raw_definition']['parameter_type'] for key, value in help_json['parameters'].items()}
    require(help_json['qgis_version'] == version and help_json['algorithm_details']['id'] == 'native:centroids',
            'BACKEND_UNAVAILABLE', 'The approved QGIS version or algorithm is unavailable')
    require(spec == {'INPUT': 'source', 'ALL_PARTS': 'boolean', 'OUTPUT': 'sink'}
            and help_json['parameters']['ALL_PARTS']['default_value'] is False
            and help_json['outputs']['OUTPUT']['type'] == 'outputVector', 'SCHEMA_DRIFT', 'QGIS centroids parameter contract changed')
    return cli, digest(json.dumps(spec, sort_keys=True, separators=(',', ':')).encode())


def reference(layer):
    srs = layer.GetSpatialRef()
    require(srs and srs.IsProjected() and abs(srs.GetLinearUnits() - 1.0) < 1e-10,
            'CRS_INVALID', 'A projected metre coordinate reference is required')
    return srs


def points_finite(geometry):
    from math import isfinite
    if geometry.GetGeometryCount():
        return all(points_finite(geometry.GetGeometryRef(i)) for i in range(geometry.GetGeometryCount()))
    return all(isfinite(value) for i in range(geometry.GetPointCount()) for value in geometry.GetPoint(i)[:2])


def fields(layer):
    definition = layer.GetLayerDefn()
    return tuple(definition.GetFieldDefn(i).GetName() for i in range(definition.GetFieldCount()))


def inspect_source(dataset, layer_name):
    from osgeo import ogr
    layer = dataset.GetLayerByName(layer_name)
    require(layer is not None, 'LAYER_NOT_FOUND', 'The specified GeoPackage layer was not found')
    srs = reference(layer)
    attrs = fields(layer)
    coords = []
    for feature in layer:
        require(len(coords) < 10_000, 'LIMIT_EXCEEDED', 'The layer exceeds the 10000 feature limit')
        geom = feature.GetGeometryRef()
        require(geom and not geom.IsEmpty() and not geom.Is3D() and not geom.IsMeasured()
                and geom.GetGeometryType() in (ogr.wkbPolygon, ogr.wkbMultiPolygon) and points_finite(geom) and geom.IsValid(),
                'GEOMETRY_INVALID', 'Use valid non-empty two-dimensional Polygon or MultiPolygon features')
        control = geom.Centroid()
        require(control is not None and points_finite(control), 'QC_FAILED', 'Could not derive a centroid control')
        coords.append((control.GetX(), control.GetY(), tuple(repr(feature.GetField(name)) for name in attrs)))
    require(coords, 'GEOMETRY_INVALID', 'The source layer is empty')
    return srs, attrs, coords


def readback(dataset, source_srs, attrs, expected):
    from math import isclose
    from osgeo import ogr
    require(dataset.GetLayerCount() == 1, 'QC_FAILED', 'Expected a single output point layer')
    layer = dataset.GetLayer(0)
    require(reference(layer).IsSame(source_srs), 'QC_FAILED', 'Output CRS changed')
    require(layer.GetFeatureCount() == len(expected), 'QC_FAILED', 'Output count differs from the input')
    required_attrs = set(fields(layer))
    require(set(attrs) <= required_attrs, 'QC_FAILED', 'Output lost source fields')
    actual = []
    for feature in layer:
        point = feature.GetGeometryRef()
        require(point and not point.IsEmpty() and point.GetGeometryType() == ogr.wkbPoint
                and points_finite(point), 'QC_FAILED', 'Output contains an invalid point')
        actual.append((point.GetX(), point.GetY(), tuple(repr(feature.GetField(name)) for name in attrs)))
    order = lambda point: (point[2], point[0], point[1])
    require(len(actual) == len(expected) and all(a[2] == b[2] and
            all(isclose(a[i], b[i], rel_tol=0, abs_tol=1e-6) for i in (0, 1))
            for a, b in zip(sorted(actual, key=order), sorted(expected, key=order))),
            'QC_FAILED', 'Output centroids or source attributes did not match the independent readback')
    return layer.GetName()


def publish(root, names, data):
    from uuid import uuid4
    with directory(root, names[:-1]) as parent:
        stage = '.gis-centroids-'+uuid4().hex
        fd = os.open(stage, os.O_EXCL | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, 'wb') as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            with directory(root, names[:-1]) as current:
                require(os.path.samestat(os.fstat(parent), os.fstat(current)), 'PATH_DENIED', 'Output directory changed')
                try:
                    os.link(stage, names[-1], src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
                except FileExistsError as error:
                    raise Refusal('OUTPUT_EXISTS', 'Choose a new destination') from error
            os.fsync(parent)
        finally:
            os.unlink(stage, dir_fd=parent)


def run(job, executable):
    from osgeo import gdal
    gdal.UseExceptions()
    gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
    gdal.SetConfigOption('PROJ_NETWORK', 'OFF')
    gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
    args = job['args']
    root = job['root']
    source_names = parts(args['input'], {'.gpkg'})
    output_names = parts(args['output'], {'.gpkg'})
    require(source_names != output_names, 'OUTPUT_EXISTS', 'Choose a destination different from the source')
    layer = args['layer']
    require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,62}', layer), 'INVALID_ARGUMENT', 'Use a simple explicit layer name')
    require(args['algorithmId'] == 'native:centroids' and args['allParts'] is False,
            'CAPABILITY_NOT_APPROVED', 'Only native:centroids with allParts false is approved')
    with directory(root, output_names[:-1]) as parent:
        try:
            os.stat(output_names[-1], dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Refusal('OUTPUT_EXISTS', 'Choose a new destination')
    limit = 16 * 2**20
    data = snapshot(root, source_names, limit)
    src, out = Path.cwd()/'source.gpkg', Path.cwd()/'result.gpkg'
    require(data[:16] == b'SQLite format 3\0', 'FORMAT_UNSUPPORTED', 'Input was not a GeoPackage')
    src.write_bytes(data)
    dataset = gdal.OpenEx(str(src), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    require(dataset is not None, 'FORMAT_UNSUPPORTED', 'The input is not a readable GeoPackage')
    srs, attrs, expected = inspect_source(dataset, layer)
    cli, schema_hash = check_parameters(executable, job['version'], job['bubblewrap'])
    parameters = {'algorithmId': 'native:centroids', 'input': args['input'], 'layer': layer,
                  'allParts': False, 'output': args['output']}
    request = {'inputs': {'INPUT': f'{src}|layername={layer}', 'ALL_PARTS': False, 'OUTPUT': str(out)}}
    reply = json.loads(command([*cli, 'run', 'native:centroids', '-'], json.dumps(request).encode(), bubblewrap=job['bubblewrap']))
    require(reply.get('results', {}).get('OUTPUT') == str(out) and out.is_file() and not out.is_symlink(),
            'QC_FAILED', 'QGIS did not produce the expected private GeoPackage')
    require(0 < out.stat().st_size <= limit and not list(out.parent.glob('result.gpkg-*')),
            'LIMIT_EXCEEDED', 'Output exceeds its budget or has uncommitted sidecars')
    target = gdal.OpenEx(str(out), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    require(target is not None, 'QC_FAILED', 'Could not reopen the output GeoPackage')
    output_layer = readback(target, srs, attrs, expected)
    target = None
    result = out.read_bytes()
    require(digest(snapshot(root, source_names, limit)) == digest(data), 'INPUT_CHANGED', 'Source changed during processing')
    crs = srs.ExportToWkt()
    require(0 < len(crs) <= 4096 and 0 < len(output_layer) <= 128, 'QC_FAILED', 'Output identity exceeds its budget')
    publish(root, output_names, result)
    return {'success': True, 'tool': 'gis_ext_qgis_processing.run', 'algorithmId': 'native:centroids', 'pluginVersion': '0.1.0',
            'callId': job['callId'], 'sessionId': job['sessionId'],
            'backend': {'version': job['version'], 'identity': job['executableSha256'], 'providerId': 'qgis-processing', 'schemaHash': schema_hash},
            'input': {'path': args['input'], 'layer': layer, 'sha256': digest(data), 'featureCount': len(expected), 'crs': crs},
            'output': {'path': args['output'], 'layer': output_layer, 'sha256': digest(result), 'featureCount': len(expected), 'crs': crs, 'sizeBytes': len(result)},
            'parametersHash': digest(json.dumps(parameters, sort_keys=True, separators=(',', ':')).encode()),
            'qc': {'status': 'PASS', 'checks': ['count', 'crs', 'geometry_type', 'coordinates', 'attributes', 'source_hash'],
                   'warnings': ['Centroids can be outside source polygons. Output FIDs can change.']},
            'scientificValidation': 'UNVERIFIED', 'cleanupWarnings': []}


def main():
    try:
        with open(sys.argv[1], encoding='utf-8') as file:
            job = json.load(file)
        reply = run(job, approved_executable(job))
    except Refusal as error:
        reply = {'status': 'error', 'code': error.code, 'message': str(error)}
    except (FileNotFoundError, PermissionError, NotADirectoryError, OSError):
        reply = {'status': 'error', 'code': 'PATH_DENIED', 'message': 'A Session file or directory could not be opened safely'}
    except (ValueError, RuntimeError):
        reply = {'status': 'error', 'code': 'BACKEND_ERROR', 'message': 'The approved backend could not verify its result'}
    print(json.dumps(reply, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
