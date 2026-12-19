"""GDAL runtime resources for raster descriptors, snapshots and safe publication."""
from __future__ import annotations
import argparse, ctypes, ctypes.util, errno, hashlib, importlib.util, json, math, os, platform, re, resource, shutil, signal, stat, sys, tempfile, time, uuid
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
"""Bounded Linux read-only GDAL inspector; private snapshots never expose source sidecars."""
from contextlib import ExitStack
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile


class Refusal(Exception):
    """Stable business failure, without a partial descriptor."""
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def check_cells(width, height, bands, maximum, message):
    count = width * height * bands
    if count > maximum:
        error = Refusal('INPUT_SIZE', message)
        error.metrics = dict(width=width, height=height, cellCount=count, maxCells=maximum)
        raise error


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def input_relative(value):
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
    check_cells(w, h, bands, limits['maxCells'], 'ENVI cell budget exceeded')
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
    value = input_relative(request['input'])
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
    for key, val in {'GDAL_PAM_ENABLED': 'NO', 'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable', 'PROJ_NETWORK': 'OFF', 'GDAL_ENABLE_WMS_CACHE': 'NO', 'CPL_VSIL_CURL_ALLOWED_EXTENSIONS': '', 'GDAL_CACHEMAX': str(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))))}.items():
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
        check_cells(w, h, n, limits['maxCells'], 'Raster cell budget exceeded')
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


def adjacent(name):
    spec = importlib.util.spec_from_file_location('grid_' + name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


d = sys.modules[__name__]
Refusal, require = d.Refusal, d.require


def relative(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096 and not any(c in value for c in ('\\', ':', '|', '\0')) and not value.startswith('/') and all(p not in ('', '.', '..') for p in value.split('/')), 'PATH', 'Use a workspace-relative path without special or dot components')
    return value


def authorized(root, value, trusted):
    relative(value)
    absolute = os.path.join(root, value)
    require(any(os.path.isabs(t) and os.path.normpath(t) == t and os.path.commonpath([absolute, t]) == t for t in trusted), 'OUTSIDE_WORKSPACE', 'Path is outside trusted roots')
    return absolute


def same_crs(a, b):
    from osgeo import osr
    left, right = osr.SpatialReference(), osr.SpatialReference()
    left.ImportFromWkt(a['crsWkt']); right.ImportFromWkt(b['crsWkt'])
    return bool(left.IsSame(right))


def same_grid(a, b, tolerance):
    # Origin/affine error is measured in reference pixel units, independent of large map origins.
    scale = min(abs(a['transform'][1]), abs(a['transform'][5]))
    return same_crs(a, b) and a['width'] == b['width'] and a['height'] == b['height'] and all(abs(x-y) <= tolerance * scale for x, y in zip(a['transform'], b['transform']))


def snapshot(job, value, private, stack):
    """Hold original file descriptors and verify both pathname identity and bytes at completion."""
    authorized(job['root'], value, job['trustedRoots'])
    # External masks cannot be ignored as all-valid content.
    with ExitStack() as check:
        root_fd = d.open_dir(job['root'], check)
        for suffix in ('.msk', '.aux.xml'):
            try:
                probe, _ = d.open_source(root_fd, value + suffix, check)
            except FileNotFoundError:
                continue
            raise Refusal('EXPLICIT_MASK_WARP_UNSUPPORTED', 'External mask/PAM sidecars require explicit ingestion; not silently ignored')
    # Reuse the established raster descriptor semantics and allowed-driver/header parsing.
    descriptor = d.inspect({**job, 'request': {'input': value}})
    root_fd = d.open_dir(job['root'], stack)
    sources = []
    for record in descriptor['files']:
        fd, st = d.open_source(root_fd, record['path'], stack)
        require(st.st_nlink == 1, 'UNSUPPORTED_LAYOUT', 'Hard-linked sources are unsupported')
        target = private / ('input.hdr' if record['role'] == 'header' else 'input.dat' if descriptor['driver'] == 'ENVI' else 'input.tif')
        with target.open('xb') as out:
            os.chmod(target, 0o600)
            sha = d.digest(fd, out, job['limits']['maxFileBytes'])
        require(sha == record['sha256'] and d.identity(st) == d.identity(os.fstat(fd)), 'CHANGED', 'Source changed during grid snapshot')
        sources.append((record, fd, st))
    def verify():
        with ExitStack() as check:
            current_root = d.open_dir(job['root'], check)
            require(d.identity(os.fstat(root_fd))[:2] == d.identity(os.fstat(current_root))[:2], 'CHANGED', 'Workspace replaced')
            for record, fd, before in sources:
                current, now = d.open_source(current_root, record['path'], check)
                require(d.identity(before) == d.identity(now) == d.identity(os.fstat(fd)), 'CHANGED', 'Source identity changed')
                require(d.digest(current, limit=before.st_size) == record['sha256'] == d.digest(fd, limit=before.st_size), 'CHANGED', 'Source bytes changed')
                require(d.identity(now) == d.identity(os.fstat(current)), 'CHANGED', 'Source changed during verification')
    return descriptor, private / ('input.dat' if descriptor['driver'] == 'ENVI' else 'input.tif'), verify


def open_raster(path, descriptor):
    from osgeo import gdal
    return gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=[descriptor['driver']], sibling_files=['input.dat', 'input.hdr'] if descriptor['driver'] == 'ENVI' else ['input.tif'], open_options=['GEOREF_SOURCES=INTERNAL'] if descriptor['driver'] == 'GTiff' else [])


def validate_grid(desc, dataset, limits):
    from osgeo import gdal
    require(desc['crsWkt'] and desc['transform'], 'CRS_OR_GRID_UNKNOWN', 'CRS and affine transform are required')
    gt = desc['transform']
    require(gt[2] == gt[4] == 0 and gt[1] > 0 and gt[5] < 0, 'UNSUPPORTED_GRID', 'Only north-up, non-rotated grids are supported')
    require(desc['bandCount'] <= limits['maxBands'], 'INPUT_SIZE', 'Band budget exceeded')
    require(not dataset.GetGCPCount() and not dataset.GetMetadata('RPC') and not dataset.GetMetadata('GEOLOCATION'), 'UNSUPPORTED_GRID', 'GCP/RPC/geolocation grids are unsupported')
    types = []
    for i in range(1, dataset.RasterCount + 1):
        band = dataset.GetRasterBand(i)
        require(band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA), 'EXPLICIT_MASK_WARP_UNSUPPORTED', 'Explicit masks and alpha bands are unsupported')
        require(band.GetColorInterpretation() in (gdal.GCI_Undefined, gdal.GCI_GrayIndex) and band.GetColorTable() is None, 'UNSUPPORTED_LAYOUT', 'Only scalar unpaletted bands are supported')
        require(band.DataType in (gdal.GDT_Byte, gdal.GDT_Int16, gdal.GDT_UInt16, gdal.GDT_Int32, gdal.GDT_UInt32, gdal.GDT_Float32, gdal.GDT_Float64), 'UNSUPPORTED_LAYOUT', 'Unsupported scalar datatype')
        require(dataset.RasterXSize * max(8, gdal.GetDataTypeSize(band.DataType) // 8) <= limits['memoryBytes'] // 8, 'INPUT_SIZE', 'Source decode row exceeds memory budget')
        types.append(band.DataType)
    require(len(set(types)) == 1, 'UNSUPPORTED_LAYOUT', 'Band datatypes must agree')
    nd = [b['noData'] for b in desc['bands']]
    require(all(v == nd[0] for v in nd) and all(v is None or isinstance(v, (int, float)) and math.isfinite(v) or v == 'NaN' for v in nd), 'NODATA_MISMATCH_UNSUPPORTED', 'NoData must be identical across bands and finite or NaN')
    return types[0]


def coverage_dataset(source, reference, private, limits):
    """Warp an all-valid geometric footprint independently of source validity/NoData."""
    from osgeo import gdal
    footprint = gdal.GetDriverByName('GTiff').Create(str(private / 'coverage-source.tif'), source.RasterXSize, source.RasterYSize, 1, gdal.GDT_Byte)
    footprint.SetGeoTransform(source.GetGeoTransform()); footprint.SetProjection(source.GetProjectionRef()); footprint.GetRasterBand(1).Fill(1)
    footprint.FlushCache()
    target = gdal.GetDriverByName('GTiff').Create(str(private / 'coverage.tif'), reference['width'], reference['height'], 1, gdal.GDT_Byte)
    target.SetGeoTransform(reference['transform']); target.SetProjection(reference['crsWkt']); target.GetRasterBand(1).SetNoDataValue(0); target.GetRasterBand(1).Fill(0)
    gdal.Warp(target, footprint, resampleAlg='near', warpMemoryLimit=limits['warpMemoryBytes'], multithread=False, errorThreshold=0, warpOptions=['INIT_DEST=NO_DATA', 'NUM_THREADS=1'])
    target.FlushCache(); footprint.Close()
    return target


def count_valid(dataset):
    """Count valid cells per band with bounded row windows and GDAL-derived masks."""
    result = []
    for i in range(1, dataset.RasterCount + 1):
        band, valid = dataset.GetRasterBand(i), 0
        for row in range(dataset.RasterYSize):
            mask = band.GetMaskBand().ReadRaster(0, row, dataset.RasterXSize, 1)
            require(mask is not None, 'OUTPUT_GRID_QC', 'Mask readback failed')
            valid += sum(v != 0 for v in mask)
        result.append(valid)
    return result


def no_replace(parent, staged, leaf):
    """Linux renameat2(RENAME_NOREPLACE); never emulate with check-then-rename."""
    lib = ctypes.CDLL(None, use_errno=True)
    require(hasattr(lib, 'renameat2'), 'WORKSPACE', 'Linux renameat2 is required')
    rename = lib.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(parent, os.fsencode(staged), parent, os.fsencode(leaf), 1) != 0:
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise Refusal('OUTPUT_EXISTS', 'Output directory already exists')
        raise OSError(code, 'Atomic no-replace publication failed')


def deny_network():
    """Fail closed unless this process can block network sockets before parsing datasets."""
    library = ctypes.util.find_library('seccomp')
    if not library:
        raise RuntimeError('libseccomp is required for the Linux runtime')
    lib = ctypes.CDLL(library, use_errno=True)
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_syscall_resolve_name.restype = ctypes.c_int
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    ctx = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW; deny socket creation/connect below.
    if not ctx:
        raise RuntimeError('Cannot create network restriction')
    try:
        for name in (b'socket', b'connect', b'socketpair'):
            syscall = lib.seccomp_syscall_resolve_name(name)
            if syscall < 0 or lib.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, syscall, 0) != 0:
                raise RuntimeError('Cannot configure network restriction')
        if lib.seccomp_load(ctx) != 0:
            raise RuntimeError('Cannot activate network restriction')
    finally:
        lib.seccomp_release(ctx)


def record(path):
    path = Path(path).resolve()
    return {'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'sizeBytes': path.stat().st_size}


def inventory():
    """Measure loaded system components and package license records; redistribution is unverified."""
    from osgeo import gdal, osr
    import osgeo
    ref = osr.SpatialReference(); ref.ImportFromEPSG(4326)
    paths = {Path(sys.executable).resolve(), Path(osgeo.__file__)}
    paths.update(Path(osgeo.__file__).parent.glob('*.so'))
    for line in Path('/proc/self/maps').read_text().splitlines():
        path = line.split(maxsplit=5)[-1]
        if path.startswith('/') and '.so' in path and Path(path).is_file():
            paths.add(Path(path))
    records = [record(p) for p in sorted(paths)]
    packages = {}
    import rpm
    database = rpm.TransactionSet()
    for item in records:
        owners = list(database.dbMatch('basenames', item['path']))
        if not owners:
            continue
        for header in owners:
            nevra, license_id, url = (header.sprintf('%{NEVRA}'), header['license'], header['url'] or '')
            if nevra in packages:
                continue
            licenses = [f.name for f in rpm.files(header) if f.fflags & rpm.RPMFILE_LICENSE]
            packages[nevra] = {'declaredLicense': license_id, 'upstream': url, 'licenseFiles': [record(p) for p in licenses if Path(p).is_file()]}
    return {'platform': platform.platform(), 'python': sys.version, 'gdalVersion': gdal.VersionInfo('RELEASE_NAME'), 'projVersion': '.'.join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)), 'drivers': {name: dict(gdal.GetDriverByName(name).GetMetadata()) for name in ('ENVI', 'GTiff')}, 'files': records, 'systemPackages': packages, 'licenseReview': 'UNVERIFIED', 'distributionReady': False}


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--backend', type=Path); parser.add_argument('--job', type=Path); args=parser.parse_args()
    if args.backend is None and args.job is None: print(json.dumps(inventory(), indent=2)); return
    if args.backend is None or args.job is None or not args.backend.is_absolute() or not args.job.is_absolute(): parser.error('--backend and --job require absolute paths')
    spec=importlib.util.spec_from_file_location('raster_backend',args.backend); backend=importlib.util.module_from_spec(spec); spec.loader.exec_module(backend); backend.main(args.job,sys.modules[__name__])
if __name__ == '__main__': main()
