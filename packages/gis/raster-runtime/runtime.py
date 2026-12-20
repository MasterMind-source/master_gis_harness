"""Shared GDAL descriptors, snapshots, streaming windows and raster publication."""
from __future__ import annotations
import argparse, ctypes, ctypes.util, errno, hashlib, importlib.util, json, math, os, platform, re, resource, shutil, signal, stat, sys, tempfile, time, uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import ExitStack
from datetime import datetime, timezone
from itertools import chain
from pathlib import Path
from typing import NamedTuple, TYPE_CHECKING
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
            require(_native_block_bytes(band) <= limits['memoryBytes'] // 8, 'INPUT_SIZE', 'Raster block exceeds decode budget')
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
    return gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=[descriptor['driver']], sibling_files=['input.dat', 'input.hdr'] if descriptor['driver'] == 'ENVI' else [Path(path).name], open_options=['GEOREF_SOURCES=INTERNAL'] if descriptor['driver'] == 'GTiff' else [])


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
        for window in iter_windows(dataset.RasterXSize, dataset.RasterYSize, (dataset.RasterXSize, 1)):
            mask = band.GetMaskBand().ReadRaster(*window)
            require(mask is not None, 'OUTPUT_GRID_QC', 'Mask readback failed')
            valid += sum(v != 0 for v in mask)
        result.append(valid)
    return result


Window = tuple[int, int, int, int]
Sample = int | float | complex
DEFAULT_WINDOW_BYTES = 64 * 1024 * 1024

if TYPE_CHECKING:
    from numpy.typing import NDArray
    from osgeo import gdal


class BandMetadata(NamedTuple):
    """GDAL data type code, raw NoData value and description of one band."""

    data_type: int
    nodata: int | float | None = None
    description: str = ''


class RasterMetadata(NamedTuple):
    """Raster grid and ordered band metadata, with optional GDAL transform and CRS WKT."""

    width: int
    height: int
    bands: tuple[BandMetadata, ...]
    transform: tuple[float, float, float, float, float, float] | None = None
    crs_wkt: str | None = None


class QARule(NamedTuple):
    """Reject raw set bits, apply an optional mask, then extract (LSB offset, width) and test keep values."""

    bit_mask: int | None = None
    keep_values: tuple[int, ...] | None = None
    reject_bits: int = 0
    bit_range: tuple[int, int] | None = None


class GeoTIFFReadback(NamedTuple):
    """Verified grid, storage properties, per-coordinate band samples and optional GDAL checksums."""

    metadata: RasterMetadata
    block_size: tuple[int, int]
    compression: str
    samples: dict[tuple[int, int], tuple[Sample, ...]]
    checksums: tuple[int, ...] | None


def iter_windows(width: int, height: int, window_size: tuple[int, int] = (256, 256), *,
                 memory_bytes: int | None = None, bytes_per_pixel: int = 1) -> Iterator[Window]:
    """Yield clipped GDAL windows (x, y, width, height) in row-major order.

    Window size specifies maximum columns and rows. A byte cap shrinks windows
    using the caller's combined bytes per pixel, including any scratch arrays.
    """
    columns, rows = window_size
    require(all(type(n) is int and n > 0 for n in (width, height, columns, rows, bytes_per_pixel)),
            'INVALID_WINDOW', 'Raster dimensions, window dimensions and bytes per pixel must be positive integers')
    columns, rows = min(columns, width), min(rows, height)
    if memory_bytes is not None:
        require(type(memory_bytes) is int and memory_bytes >= bytes_per_pixel,
                'INPUT_SIZE', 'Window memory budget cannot hold one pixel')
        pixels = memory_bytes // bytes_per_pixel
        columns = min(columns, pixels)
        rows = min(rows, pixels // columns)
    for y in range(0, height, rows):
        for x in range(0, width, columns):
            yield x, y, min(columns, width - x), min(rows, height - y)


def _selected_bands(dataset, bands):
    indexes = tuple(range(1, dataset.RasterCount + 1) if bands is None else bands)
    require(indexes and all(type(i) is int and 1 <= i <= dataset.RasterCount for i in indexes),
            'INVALID_BAND', 'Select at least one valid 1-based band index')
    return tuple(dataset.GetRasterBand(i) for i in indexes)


def raster_metadata(dataset: gdal.Dataset, *, bands: Sequence[int] | None = None) -> RasterMetadata:
    """Return grid metadata and raw NoData for the selected 1-based bands in caller order."""
    metadata = tuple(BandMetadata(b.DataType, b.GetNoDataValue(), b.GetDescription())
                     for b in _selected_bands(dataset, bands))
    return RasterMetadata(dataset.RasterXSize, dataset.RasterYSize, metadata,
                          dataset.GetGeoTransform(can_return_null=True), dataset.GetProjectionRef() or None)


def _array_dtype(data_type):
    import numpy as np
    from osgeo import gdal, gdal_array

    if data_type == gdal.GDT_CInt32:
        return np.dtype('complex128')
    numeric_type = gdal_array.GDALTypeCodeToNumericTypeCode(data_type)
    require(numeric_type is not None, 'INVALID_BAND', 'GDAL band type has no NumPy representation')
    return np.dtype(numeric_type)


def _native_block_bytes(band):
    from osgeo import gdal

    return math.prod(band.GetBlockSize()) * max(1, gdal.GetDataTypeSize(band.DataType) // 8)


def _read_budget(dataset, selected, memory_bytes):
    if dataset.GetMetadataItem('INTERLEAVE', 'IMAGE_STRUCTURE') == 'PIXEL':
        decode_bytes = sum(_native_block_bytes(b) for b in _selected_bands(dataset, None))
    else:
        decode_bytes = max(_native_block_bytes(b) for b in selected)
    require(type(memory_bytes) is int and decode_bytes <= memory_bytes,
            'INPUT_SIZE', 'Source raster block exceeds the decode budget')
    return sum(_array_dtype(b.DataType).itemsize for b in selected)


def _check_window(width, height, window):
    x, y, columns, rows = window
    require(all(type(n) is int for n in window) and x >= 0 and y >= 0 and columns > 0 and rows > 0
            and x + columns <= width and y + rows <= height,
            'INVALID_WINDOW', 'Window must be nonempty and inside the raster')


def _read_window(bands, window):
    from osgeo import gdal

    try:
        # NumPy complex64 cannot represent every component of GDAL CInt32.
        arrays = tuple(b.ReadAsArray(*window, buf_type=gdal.GDT_CFloat64) if b.DataType == gdal.GDT_CInt32
                       else b.ReadAsArray(*window) for b in bands)
    except RuntimeError as error:
        raise Refusal('RASTER_READ_FAILED', 'Cannot decode raster window') from error
    require(all(a is not None and a.shape == (window[3], window[2]) for a in arrays),
            'RASTER_READ_FAILED', 'Raster window did not return the requested pixels')
    return arrays


def read_raster_window(dataset: gdal.Dataset, window: Window, *, bands: Sequence[int] | None = None,
                       memory_bytes: int = DEFAULT_WINDOW_BYTES) -> tuple[NDArray, ...]:
    """Read one GDAL window as an ordered tuple of native 2D NumPy arrays.

    The cap limits array payloads and admits the native decode block. GDAL
    cache, driver scratch memory and caller-retained arrays are separate.
    """
    _check_window(dataset.RasterXSize, dataset.RasterYSize, window)
    selected = _selected_bands(dataset, bands)
    bytes_per_pixel = _read_budget(dataset, selected, memory_bytes)
    require(window[2] * window[3] * bytes_per_pixel <= memory_bytes,
            'INPUT_SIZE', 'Requested raster window exceeds the memory budget')
    return _read_window(selected, window)


def iter_raster_windows(dataset: gdal.Dataset, *, bands: Sequence[int] | None = None,
                        window_size: tuple[int, int] | None = None,
                        memory_bytes: int = DEFAULT_WINDOW_BYTES) -> Iterator[tuple[Window, tuple[NDArray, ...]]]:
    """Yield (window, arrays) while the caller keeps the GDAL dataset open.

    Bands use 1-based indexes in caller order. The first selected band's native
    block size is the default. The cap has the same scope as read_raster_window.
    """
    selected = _selected_bands(dataset, bands)
    bytes_per_pixel = _read_budget(dataset, selected, memory_bytes)
    size = selected[0].GetBlockSize() if window_size is None else window_size
    for window in iter_windows(dataset.RasterXSize, dataset.RasterYSize, size,
                               memory_bytes=memory_bytes, bytes_per_pixel=bytes_per_pixel):
        yield window, _read_window(selected, window)


def _qa_valid(qa, rule):
    import numpy as np

    words = np.ma.getdata(qa)
    require(qa.dtype.kind in 'iu', 'INVALID_QA', 'Use an integer QA array')
    bits = qa.dtype.itemsize * 8
    limit = (1 << bits) - 1
    bit_masks = (rule.reject_bits,) if rule.bit_mask is None else (rule.reject_bits, rule.bit_mask)
    require(all(type(n) is int and 0 <= n <= limit for n in bit_masks),
            'INVALID_QA', 'QA masks must fit the QA word width')
    raw = words.view(np.dtype(f'u{qa.dtype.itemsize}').newbyteorder(qa.dtype.byteorder))
    valid = (raw & rule.reject_bits) == 0
    if np.ma.isMaskedArray(qa):
        valid &= ~np.ma.getmaskarray(qa)
    codes = raw if rule.bit_mask is None else raw & rule.bit_mask
    if rule.bit_range is not None:
        offset, width = rule.bit_range
        require(type(offset) is int and type(width) is int and offset >= 0 and width > 0 and offset + width <= bits,
                'INVALID_QA', 'QA bit range must fit the QA word width')
        codes = (codes >> offset) & ((1 << width) - 1)
        limit = (1 << width) - 1
    if rule.keep_values is not None:
        require(all(type(n) is int and 0 <= n <= limit for n in rule.keep_values),
                'INVALID_QA', 'QA keep values must fit the selected code width')
        valid &= np.isin(codes, np.asarray(rule.keep_values, dtype=raw.dtype), kind='sort')
    return valid


def build_valid_mask(values: NDArray, *, nodata: int | float | None = None,
                     valid_range: tuple[int | float | None, int | float | None] = (None, None),
                     qa: NDArray | None = None, qa_rule: QARule | None = None) -> NDArray:
    """Return boolean validity for one band window, with True for retained pixels.

    Exclude masked values, NaN/Inf and any declared NoData sentinel. Range bounds
    are inclusive and may be omitted individually. QA words must have the same
    shape as values, and masked QA words are invalid.
    """
    import numpy as np

    data = np.ma.getdata(values)
    valid = np.isfinite(data)
    if np.ma.isMaskedArray(values):
        valid &= ~np.ma.getmaskarray(values)
    if isinstance(nodata, np.generic):
        nodata = nodata.item()
    if data.dtype.kind in 'iu' and isinstance(nodata, float):
        nodata = int(nodata) if nodata.is_integer() else None
    if nodata is not None:
        valid &= data != nodata
    lower, upper = valid_range
    require(lower is None or upper is None or lower <= upper,
            'INVALID_RANGE', 'Valid range minimum must be at most its maximum')
    if data.dtype.kind in 'iu':
        # Float promotion can compare adjacent 64-bit integers as equal.
        if isinstance(lower, (float, np.floating)) and math.isfinite(lower):
            lower = math.ceil(lower)
        if isinstance(upper, (float, np.floating)) and math.isfinite(upper):
            upper = math.floor(upper)
    if lower is not None:
        valid &= data >= lower
    if upper is not None:
        valid &= data <= upper
    if qa_rule is not None or qa is not None:
        require(qa_rule is not None and qa is not None and qa.shape == values.shape,
                'INVALID_QA', 'Supply a QA rule and a QA array matching the data window')
        valid &= _qa_valid(qa, qa_rule)
    return valid


def _nodata_for_dtype(value, dtype):
    import numpy as np

    if isinstance(value, np.generic):
        value = value.item()
    if dtype.kind in 'iu':
        bounds = np.iinfo(dtype)
        require(bounds.min <= value <= bounds.max and int(value) == value,
                'INVALID_NODATA', 'NoData must be an integer within the band data type')
        return int(value)
    with np.errstate(over='ignore'):
        stored = dtype.type(value).item()
    require(not np.isfinite(value) or np.isfinite(stored),
            'INVALID_NODATA', 'NoData exceeds the band data type')
    return stored


def apply_valid_mask(values: NDArray, valid: NDArray, *, fill: int | float | None = None) -> NDArray:
    """Return a masked view or a NoData-filled copy of the same dtype when fill is supplied."""
    import numpy as np

    require(valid.dtype == np.bool_ and valid.shape == values.shape,
            'INVALID_MASK', 'Use a boolean valid mask matching the data window')
    invalid = ~valid
    data = np.ma.getdata(values)
    if fill is None:
        return np.ma.array(data, mask=invalid, copy=False)
    result = data.copy()
    result[invalid] = _nodata_for_dtype(fill, values.dtype)
    return result


def _same_value(left, right):
    if left == right:
        return True
    if left is None or right is None:
        return False
    if isinstance(left, complex) or isinstance(right, complex):
        return (_same_value(left.real, right.real) and _same_value(left.imag, right.imag))
    return left != left and right != right


def _same_metadata(expected, actual):
    if (expected.width, expected.height, expected.transform) != (actual.width, actual.height, actual.transform):
        return False
    if expected.crs_wkt != actual.crs_wkt:
        if not (expected.crs_wkt and actual.crs_wkt and
                same_crs({'crsWkt': expected.crs_wkt}, {'crsWkt': actual.crs_wkt})):
            return False
    return len(expected.bands) == len(actual.bands) and all(
        left.data_type == right.data_type and left.description == right.description and _same_value(left.nodata, right.nodata)
        for left, right in zip(expected.bands, actual.bands))


def _sample_points(width, height):
    return tuple(dict.fromkeys(((0, 0), (width - 1, 0), (width // 2, height // 2),
                               (0, height - 1), (width - 1, height - 1))))


def verify_geotiff(path: str | Path, *, expected_metadata: RasterMetadata | None = None,
                   expected_samples: Mapping[tuple[int, int], Sequence[Sample]] | None = None,
                   checksum_window: Window | None = None, expected_checksums: Sequence[int] | None = None,
                   memory_bytes: int = DEFAULT_WINDOW_BYTES) -> GeoTIFFReadback:
    """Read internal GeoTIFF metadata and band samples from a trusted local file.

    Samples default to the corners and center. A mapping of (x, y) to expected
    band values selects the points to compare. Optional GDAL checksums cover
    only the specified window. Mismatches raise Refusal with code OUTPUT_QC_FAILED.
    """
    from osgeo import gdal

    require(expected_checksums is None or checksum_window is not None,
            'INVALID_WINDOW', 'Provide a window when comparing checksums')
    try:
        with gdal.ExceptionMgr(useExceptions=True):
            dataset = open_raster(path, {'driver': 'GTiff'})
            require(dataset is not None, 'OUTPUT_QC_FAILED', 'Cannot reopen GeoTIFF')
            with dataset:
                metadata = raster_metadata(dataset)
                require(expected_metadata is None or _same_metadata(expected_metadata, metadata),
                        'OUTPUT_QC_FAILED', 'GeoTIFF grid or band metadata differ from expected values')
                bands = _selected_bands(dataset, None)
                bytes_per_pixel = _read_budget(dataset, bands, memory_bytes)
                require(bytes_per_pixel <= memory_bytes, 'INPUT_SIZE', 'Readback budget cannot hold one pixel')
                points = _sample_points(metadata.width, metadata.height) if expected_samples is None else expected_samples
                samples = {}
                for x, y in points:
                    window = (x, y, 1, 1)
                    _check_window(metadata.width, metadata.height, window)
                    sample = tuple(a.item() for a in _read_window(bands, window))
                    if expected_samples is not None:
                        expected = expected_samples[x, y]
                        require(len(expected) == len(sample) and all(_same_value(a, b) for a, b in zip(expected, sample)),
                                'OUTPUT_QC_FAILED', 'GeoTIFF samples differ from expected values')
                    samples[x, y] = sample
                checksums = None
                if checksum_window is not None:
                    _check_window(metadata.width, metadata.height, checksum_window)
                    require(checksum_window[2] * checksum_window[3] * bytes_per_pixel <= memory_bytes,
                            'INPUT_SIZE', 'Checksum window exceeds the readback memory budget')
                    checksums = tuple(b.Checksum(*checksum_window) for b in bands)
                    require(all(n >= 0 for n in checksums) and
                            (expected_checksums is None or tuple(expected_checksums) == checksums),
                            'OUTPUT_QC_FAILED', 'GeoTIFF checksum failed or differs from expected values')
                return GeoTIFFReadback(metadata, tuple(bands[0].GetBlockSize()),
                                       dataset.GetMetadataItem('COMPRESSION', 'IMAGE_STRUCTURE') or 'NONE', samples, checksums)
    except RuntimeError as error:
        raise Refusal('OUTPUT_QC_FAILED', 'Cannot verify GeoTIFF readback') from error


def _check_geotiff_layout(metadata, dtype, block_size, compression, memory_bytes):
    require(all(b.data_type == metadata.bands[0].data_type for b in metadata.bands),
            'INVALID_BAND', 'GeoTIFF bands must use one data type')
    nd = metadata.bands[0].nodata
    require(all(_same_value(b.nodata, nd) for b in metadata.bands),
            'INVALID_NODATA', 'GeoTIFF requires the same NoData value for every band')
    require(len(block_size) == 2 and all(type(n) is int and n > 0 and n % 16 == 0 for n in block_size),
            'INVALID_WINDOW', 'GeoTIFF tile dimensions must be positive multiples of 16')
    require(compression in ('NONE', 'LZW', 'DEFLATE', 'ZSTD', 'PACKBITS', 'LZMA'),
            'INVALID_COMPRESSION', 'Choose a supported lossless GeoTIFF compression')
    require(type(memory_bytes) is int and math.prod(block_size) * dtype.itemsize <= memory_bytes,
            'INPUT_SIZE', 'GeoTIFF tile exceeds the write memory budget')
    if nd is None or dtype.kind == 'c':
        return metadata
    stored = _nodata_for_dtype(nd, dtype)
    return metadata._replace(bands=tuple(b._replace(nodata=stored) for b in metadata.bands))


def _write_geotiff_windows(dataset, metadata, dtype, windows, read_window):
    import numpy as np
    from osgeo import gdal

    if metadata.transform is not None:
        require(dataset.SetGeoTransform(metadata.transform) == gdal.CE_None,
                'RASTER_WRITE_FAILED', 'Cannot write GeoTIFF transform')
    if metadata.crs_wkt:
        require(dataset.SetProjection(metadata.crs_wkt) == gdal.CE_None,
                'RASTER_WRITE_FAILED', 'Cannot write GeoTIFF CRS')
    bands = _selected_bands(dataset, None)
    for band, spec in zip(bands, metadata.bands):
        if spec.nodata is not None:
            require(band.SetNoDataValue(spec.nodata) == gdal.CE_None,
                    'RASTER_WRITE_FAILED', 'Cannot write GeoTIFF NoData')
        band.SetDescription(spec.description)
    points = _sample_points(metadata.width, metadata.height)
    samples = {}
    for window in windows:
        x, y, columns, rows = window
        arrays = read_window(window)
        require(len(arrays) == len(bands) and all(
            isinstance(a, np.ndarray) and not np.ma.isMaskedArray(a) and a.dtype == dtype and a.shape == (rows, columns)
            for a in arrays), 'INVALID_WINDOW', 'Supply one array of the declared type and window size per band')
        for band, array in zip(bands, arrays):
            require(band.WriteArray(array, x, y) == gdal.CE_None,
                    'RASTER_WRITE_FAILED', 'Cannot write GeoTIFF window')
        for sx, sy in points:
            if x <= sx < x + columns and y <= sy < y + rows:
                samples[sx, sy] = tuple(a[sy - y, sx - x].item() for a in arrays)
        del arrays, array
    return samples


def write_geotiff(path: str | Path, metadata: RasterMetadata, read_window: Callable[[Window], Sequence[NDArray]], *,
                  block_size: tuple[int, int] = (256, 256), compression: str = 'DEFLATE',
                  memory_bytes: int = DEFAULT_WINDOW_BYTES) -> GeoTIFFReadback:
    """Write a tiled GeoTIFF from a callback returning one 2D array per band.

    The callback receives each bounded window in row-major order. The runtime
    checks staged metadata and samples before publishing with atomic no-replace
    rename into the caller's trusted output directory. Pre-publication failure
    removes the private stage and leaves the target untouched.
    """
    from osgeo import gdal

    require(metadata.bands, 'INVALID_BAND', 'Declare at least one GeoTIFF band')
    dtype = _array_dtype(metadata.bands[0].data_type)
    compression = compression.upper()
    block_size = tuple(block_size)
    metadata = _check_geotiff_layout(metadata, dtype, block_size, compression, memory_bytes)
    windows = iter_windows(metadata.width, metadata.height, block_size, memory_bytes=memory_bytes,
                           bytes_per_pixel=dtype.itemsize * len(metadata.bands))
    first = next(windows)
    target = Path(path)
    require(target.name and target.name != '..', 'PATH', 'Supply a GeoTIFF file path')
    bx, by = block_size
    options = ['TILED=YES', f'BLOCKXSIZE={bx}', f'BLOCKYSIZE={by}', f'COMPRESS={compression}',
               'BIGTIFF=IF_SAFER', 'INTERLEAVE=BAND', 'NUM_THREADS=1']
    published = False
    try:
        with ExitStack() as stack, gdal.ExceptionMgr(useExceptions=True):
            parent = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close, parent)
            stage = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=f'/proc/self/fd/{parent}', prefix='.raster-')))
            image = stage / 'image.tif'
            driver = gdal.GetDriverByName('GTiff')
            dataset = driver.Create(str(image), metadata.width, metadata.height, len(metadata.bands),
                                    metadata.bands[0].data_type, options=options)
            require(dataset is not None, 'RASTER_WRITE_FAILED', 'Cannot create tiled GeoTIFF')
            try:
                samples = _write_geotiff_windows(dataset, metadata, dtype, chain((first,), windows), read_window)
            finally:
                require(dataset.Close() == gdal.CE_None, 'RASTER_WRITE_FAILED', 'Cannot finish GeoTIFF')
            readback = verify_geotiff(image, expected_metadata=metadata, expected_samples=samples, memory_bytes=memory_bytes)
            require(readback.block_size == block_size and readback.compression == compression,
                    'OUTPUT_QC_FAILED', 'GeoTIFF tile size or compression differs from the request')
            require(tuple(stage.iterdir()) == (image,), 'OUTPUT_QC_FAILED', 'GeoTIFF requires an external sidecar')
            no_replace(parent, f'{stage.name}/{image.name}', target.name)
            published = True
            return readback
    except (OSError, RuntimeError) as error:
        if published:
            raise Refusal('OUTPUT_CLEANUP_FAILED', 'GeoTIFF was published, but staging cleanup failed') from error
        raise Refusal('RASTER_WRITE_FAILED', 'Cannot write and publish tiled GeoTIFF') from error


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
