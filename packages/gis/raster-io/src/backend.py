"""Bounded Linux read-only GDAL inspector; private snapshots never expose source sidecars."""
from __future__ import annotations
import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import stat
import tempfile


class Refusal(Exception):
    """Stable business failure, without a partial descriptor."""
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def relative(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096 and not any(c in value for c in ('\\', ':', '|', '\0')) and not value.startswith('/') and all(p not in ('', '.', '..') for p in value.split('/')), 'PATH', 'Use a workspace-relative path without special or dot components')
    require(Path(value).suffix.lower() in ('.dat', '.tif', '.tiff'), 'PATH', 'Only .dat/.tif/.tiff are supported')
    return value


def identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def open_dir(path, stack):
    require(isinstance(path, str) and os.path.isabs(path) and os.path.normpath(path) == path, 'WORKSPACE', 'Configure a canonical absolute workspace/root')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    for component in path.split('/')[1:]:
        if not component:
            continue
        # O_DIRECTORY can report ENOTDIR for a symlink; classify it before open.
        require(not stat.S_ISLNK(os.stat(component, dir_fd=fd, follow_symlinks=False).st_mode), 'SYMLINK', 'Workspace directories must not be symlinks')
        fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        stack.callback(os.close, fd)
    return fd


def open_source(root_fd, value, stack):
    fd = root_fd
    for component in value.split('/')[:-1]:
        require(not stat.S_ISLNK(os.stat(component, dir_fd=fd, follow_symlinks=False).st_mode), 'SYMLINK', 'Source directories must not be symlinks')
        fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        stack.callback(os.close, fd)
    leaf = value.split('/')[-1]
    st = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
    require(not stat.S_ISLNK(st.st_mode), 'SYMLINK', 'Source must not be a symlink')
    require(stat.S_ISREG(st.st_mode), 'NOT_FILE', 'Source must be a regular file')
    source = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    stack.callback(os.close, source)
    require(identity(st) == identity(os.fstat(source)), 'CHANGED', 'Source changed while opening')
    return source, st


def digest(fd, destination=None, limit=None):
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    size = 0
    while chunk := os.read(fd, 1024 * 1024):
        size += len(chunk)
        require(limit is None or size <= limit, 'CHANGED', 'Source grew while reading')
        h.update(chunk)
        if destination is not None:
            destination.write(chunk)
    return h.hexdigest()


TYPES = {1: 1, 2: 2, 3: 4, 4: 4, 5: 8, 6: 8, 9: 16, 12: 2, 13: 4, 14: 8, 15: 8}


def header_layout(raw, size, limits):
    require(len(raw) <= 65536, 'HEADER_LIMIT', 'ENVI header exceeds 64 KiB')
    try:
        text = raw.decode('utf-8')
    except UnicodeError as error:
        raise Refusal('INVALID_HEADER', 'ENVI header must be UTF-8/ASCII') from error
    require(text.splitlines() and text.splitlines()[0].strip() == 'ENVI', 'INVALID_HEADER', 'Missing ENVI signature')
    # Fold brace lists, rejecting malformed or duplicate fields rather than guessing.
    fields = {}
    pending = ''
    for line in text.splitlines()[1:]:
        line = line.strip()
        if not line or line.startswith(';'):
            continue
        pending += ' ' + line
        if pending.count('{') > pending.count('}'):
            continue
        require(pending.count('{') == pending.count('}'), 'INVALID_HEADER', 'Unbalanced header list')
        require('=' in pending, 'INVALID_HEADER', 'Malformed header field')
        key, value = pending.split('=', 1)
        key = key.strip().lower()
        require(key not in fields, 'INVALID_HEADER', 'Duplicate header field')
        fields[key] = value.strip()
        pending = ''
    require(not pending, 'INVALID_HEADER', 'Unterminated header list')
    def number(key, default=None):
        value = fields.get(key, default)
        require(isinstance(value, str) and re.fullmatch(r'[0-9]+', value) is not None, 'INVALID_HEADER', 'Missing or invalid ' + key)
        return int(value)
    w, h, bands = number('samples'), number('lines'), number('bands')
    dtype, order, offset = number('data type'), number('byte order'), number('header offset', '0')
    interleave = fields.get('interleave', '').lower()
    require(w > 0 and h > 0 and 1 <= bands <= 32, 'INVALID_HEADER', 'Invalid dimensions/band count')
    require(dtype in TYPES and order in (0, 1) and interleave in ('bsq', 'bil', 'bip'), 'UNSUPPORTED_LAYOUT', 'Unsupported ENVI datatype/byte order/interleave')
    require(fields.get('file type', 'ENVI Standard').strip() == 'ENVI Standard', 'UNSUPPORTED_LAYOUT', 'Only ENVI Standard is supported')
    require(w * h * bands <= limits['maxCells'], 'INPUT_SIZE', 'ENVI cell budget exceeded')
    expected = offset + w * h * bands * TYPES[dtype]
    require(expected <= limits['maxFileBytes'], 'INPUT_SIZE', 'ENVI byte budget exceeded')
    require(size == expected, 'SIZE_MISMATCH', 'ENVI data size differs from declared layout')
    return {'interleave': interleave, 'byteOrder': order, 'headerOffset': offset, 'expectedBytes': expected}, (w, h, bands, dtype), fields


def finite_or_null(value):
    if value is None:
        return None
    require(math.isfinite(value), 'INVALID_RASTER', 'Non-finite scale/offset')
    return 0.0 if value == 0 else value


def nodata(value):
    if value is None:
        return None
    if math.isfinite(value):
        return 0.0 if value == 0 else value
    return 'NaN' if math.isnan(value) else ('Infinity' if value > 0 else '-Infinity')


def inspect(job):
    """Return authoritative descriptor only after snapshot and source identities agree."""
    require(os.name == 'posix' and hasattr(os, 'O_NOFOLLOW'), 'WORKSPACE', 'This runtime requires Linux no-follow file descriptors')
    request = job['request']
    require(isinstance(request, dict) and set(request) == {'input'}, 'CONTRACT', 'Expected only input')
    value = relative(request['input'])
    limits = job['limits']
    for key, ceiling in {'maxFileBytes': 536870912, 'maxCells': 100000000, 'memoryBytes': 4294967296}.items():
        require(type(limits.get(key)) is int and 0 < limits[key] <= ceiling, 'CONTRACT', 'Invalid host budget: ' + key)
    require(limits['memoryBytes'] >= 268435456, 'CONTRACT', 'Memory budget must be at least 256 MiB')
    root = job['root']
    absolute = os.path.join(root, value)
    require(any(os.path.commonpath([absolute, trusted]) == trusted for trusted in job['trustedRoots'] if os.path.isabs(trusted) and os.path.normpath(trusted) == trusted), 'OUTSIDE_WORKSPACE', 'Input is outside trusted roots')
    with ExitStack() as stack:
        root_fd = open_dir(root, stack)
        sources = []
        names = [(value, 'raster')]
        if value.lower().endswith('.dat'):
            names.append((value[:-4] + '.hdr', 'header'))
        for name, role in names:
            try:
                fd, st = open_source(root_fd, name, stack)
            except FileNotFoundError as error:
                raise Refusal('MISSING_HEADER' if role == 'header' else 'NOT_FOUND', 'Required input file is absent') from error
            require(st.st_size > 0, 'INPUT_SIZE', 'Empty input is not supported')
            require(st.st_size <= (65536 if role == 'header' else limits['maxFileBytes']), 'HEADER_LIMIT' if role == 'header' else 'INPUT_SIZE', 'Input exceeds host byte budget')
            sources.append((name, role, fd, st))
        layout = shape = fields = None
        if len(sources) == 2:
            raw = os.read(sources[1][2], 65537)
            layout, shape, fields = header_layout(raw, sources[0][3].st_size, limits)
        with tempfile.TemporaryDirectory(prefix='snapshot-', dir=job.get('tempRoot')) as private:
            os.chmod(private, 0o700)
            files = []
            for name, role, fd, st in sources:
                target = Path(private) / ('input.dat' if len(sources) == 2 and role == 'raster' else 'input.hdr' if role == 'header' else 'input.tif')
                out_fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(out_fd, 'wb') as out:
                    sha = digest(fd, out, st.st_size)
                require(identity(os.fstat(fd)) == identity(st), 'CHANGED', 'Input changed during snapshot')
                files.append({'role': role, 'path': name, 'size': st.st_size, 'sha256': sha, 'modifiedAt': datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat()})
            result = describe(Path(private) / ('input.dat' if len(sources) == 2 else 'input.tif'), limits, layout, shape, fields)
            # Reopen from the absolute workspace to detect parent directory replacement.
            with ExitStack() as verify_stack:
                current_root = open_dir(root, verify_stack)
                require(identity(os.fstat(current_root))[:2] == identity(os.fstat(root_fd))[:2], 'CHANGED', 'Workspace changed')
                for (name, role, fd, st), record in zip(sources, files):
                    try:
                        current, now = open_source(current_root, name, verify_stack)
                    except (OSError, Refusal) as error:
                        raise Refusal('CHANGED', 'Input path changed during inspection') from error
                    require(identity(st) == identity(now) == identity(os.fstat(fd)), 'CHANGED', 'Input identity changed')
                    require(digest(fd, limit=st.st_size) == record['sha256'] == digest(current, limit=st.st_size), 'CHANGED', 'Input content changed')
                    require(identity(st) == identity(os.fstat(fd)) == identity(os.fstat(current)), 'CHANGED', 'Input changed during verification')
            return {'success': True, 'tool': 'raster.inspect', 'path': value, **result, 'files': files}


def describe(path, limits, layout, shape, fields):
    from osgeo import gdal, osr
    gdal.UseExceptions()
    osr.UseExceptions()
    for key, val in {'GDAL_PAM_ENABLED': 'NO', 'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable', 'PROJ_NETWORK': 'OFF', 'GDAL_ENABLE_WMS_CACHE': 'NO', 'CPL_VSIL_CURL_ALLOWED_EXTENSIONS': '', 'GDAL_CACHEMAX': '16'}.items():
        gdal.SetConfigOption(key, val)
    driver = 'ENVI' if layout else 'GTiff'
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=[driver], sibling_files=['input.dat', 'input.hdr'] if layout else ['input.tif'], open_options=['GEOREF_SOURCES=INTERNAL'] if driver == 'GTiff' else [])
    except RuntimeError as error:
        raise Refusal('INVALID_RASTER', 'Cannot open allowed raster driver') from error
    require(dataset is not None and dataset.GetDriver().ShortName == driver, 'INVALID_RASTER', 'Unexpected raster driver')
    try:
        w, h, n = dataset.RasterXSize, dataset.RasterYSize, dataset.RasterCount
        require(w > 0 and h > 0 and 1 <= n <= 32, 'INVALID_RASTER', 'Invalid shape/band count')
        require(w * h * n <= limits['maxCells'], 'INPUT_SIZE', 'Raster cell budget exceeded')
        if shape:
            require((w, h, n) == shape[:3], 'INVALID_RASTER', 'GDAL dimensions disagree with ENVI header')
        transform = dataset.GetGeoTransform(can_return_null=True)
        bounds = resolution = None
        if transform is not None:
            transform = tuple(0.0 if x == 0 else x for x in transform)
            require(all(math.isfinite(x) for x in transform) and transform[1] * transform[5] - transform[2] * transform[4] != 0, 'INVALID_GEOREFERENCE', 'Affine transform is non-finite or degenerate')
            corners = [(transform[0] + x * transform[1] + y * transform[2], transform[3] + x * transform[4] + y * transform[5]) for x, y in [(0, 0), (w, 0), (0, h), (w, h)]]
            require(all(math.isfinite(v) for xy in corners for v in xy), 'INVALID_GEOREFERENCE', 'Non-finite affine extent')
            bounds = [min(x for x, y in corners), min(y for x, y in corners), max(x for x, y in corners), max(y for x, y in corners)]
            resolution = [math.hypot(transform[1], transform[4]), math.hypot(transform[2], transform[5])]
        crs = dataset.GetProjectionRef() or None
        if crs:
            try:
                ref = osr.SpatialReference(); ref.ImportFromWkt(crs)
                require(ref.Validate() == 0, 'INVALID_GEOREFERENCE', 'Invalid declared CRS')
            except RuntimeError as error:
                raise Refusal('INVALID_GEOREFERENCE', 'Invalid declared CRS') from error
        def declarations(key):
            text = (fields or {}).get(key)
            if not text:
                return [None] * n
            values = [v.strip() for v in text.strip('{}').split(',')]
            require(len(values) == n and all(values), 'INVALID_HEADER', 'ENVI ' + key + ' list must match bands')
            return values
        wavelengths = declarations('wavelength')
        units = (fields or {}).get('wavelength units')
        bands = []
        for index in range(1, n + 1):
            band = dataset.GetRasterBand(index)
            if shape:
                require(gdal.GetDataTypeSize(band.DataType) // 8 == TYPES[shape[3]], 'INVALID_RASTER', 'GDAL datatype disagrees with ENVI layout')
            block = band.GetBlockSize()
            require(block[0] * block[1] * max(1, gdal.GetDataTypeSize(band.DataType) // 8) <= limits['memoryBytes'] // 8, 'INPUT_SIZE', 'Raster block exceeds decode budget')
            try:
                probe = band.ReadRaster(0, 0, 1, 1, buf_xsize=1, buf_ysize=1)
                require(probe is not None and len(probe) == gdal.GetDataTypeSize(band.DataType) // 8, 'RASTER_READ_FAILED', 'One-pixel band probe failed')
            except RuntimeError as error:
                raise Refusal('RASTER_READ_FAILED', 'One-pixel band probe failed') from error
            bands.append({'band': index, 'dataType': gdal.GetDataTypeName(band.DataType), 'description': band.GetDescription() or '', 'wavelength': wavelengths[index - 1], 'wavelengthUnit': units, 'noData': nodata(band.GetNoDataValue()), 'scale': finite_or_null(band.GetScale()), 'offset': finite_or_null(band.GetOffset()), 'unit': band.GetUnitType() or None})
        return {'driver': driver, 'width': w, 'height': h, 'bandCount': n, 'bands': bands, 'crsWkt': crs, 'transform': list(transform) if transform else None, 'resolution': resolution, 'bounds': bounds, 'layout': layout, 'science': {'radiometry': 'UNKNOWN', 'acquisitionDate': 'UNVERIFIED', 'registration': 'UNVERIFIED', 'cloudShadowMask': 'UNVERIFIED', 'forestMask': 'UNVERIFIED'}, 'warnings': ['FULL_RASTER_NOT_VALIDATED: only one pixel per band was probed', 'METADATA_DECLARATIONS_NOT_SCIENTIFIC_CERTIFICATION', 'EXTERNAL_SIDECARS_IGNORED'], 'missing': [key for key, val in [('crsWkt', crs), ('transform', transform)] if val is None], 'gdalVersion': gdal.VersionInfo('RELEASE_NAME')}
    finally:
        dataset.Close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--job', required=True)
    args = parser.parse_args()
    try:
        job = json.loads(Path(args.job).read_text())
        memory = job['limits']['memoryBytes']
        require(type(memory) is int and 268435456 <= memory <= 4294967296, 'CONTRACT', 'Invalid memory budget')
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        # Isolated mode excludes script-directory imports; load only the installed adjacent resource.
        import importlib.util
        runtime_spec = importlib.util.spec_from_file_location('raster_runtime', Path(__file__).with_name('runtime.py'))
        runtime = importlib.util.module_from_spec(runtime_spec)
        runtime_spec.loader.exec_module(runtime)
        runtime.deny_network()
        result = inspect(job)
    except Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except OSError as error:
        code = {errno.ENOENT: 'NOT_FOUND', errno.EACCES: 'PERMISSION', errno.EPERM: 'PERMISSION', errno.ELOOP: 'SYMLINK', errno.ENOTDIR: 'NOT_FILE'}.get(error.errno, 'RASTER_READ_FAILED')
        result = {'success': False, 'code': code, 'message': 'Input could not be safely read'}
    except Exception as error:
        result = {'success': False, 'code': 'RASTER_READ_FAILED', 'message': 'Raster inspection failed: ' + type(error).__name__}
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
