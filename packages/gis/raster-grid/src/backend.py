"""Finite, snapshot-based GDAL grid operations and Linux no-replace publication."""
from __future__ import annotations
import argparse
from contextlib import ExitStack
import ctypes
import errno
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import resource
import shutil
import signal
import stat
import tempfile
import time


def adjacent(name):
    spec = importlib.util.spec_from_file_location('grid_' + name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


d = adjacent('descriptor')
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


def operate(job):
    """Return a verified receipt; failures before publication leave no consumable output."""
    from osgeo import gdal, osr
    gdal.UseExceptions(); osr.UseExceptions()
    require(not (Path(job['tempRoot']) / 'cancelled').exists(), 'CANCELLED', 'Operation cancelled before input access')
    started = time.time()
    request, limits = job['request'], job['limits']
    tool = request.get('tool')
    pair = tool == 'raster.prepare_pair'
    fields = {'tool', 'reference', 'target', 'output', 'mode', 'resampling', 'dataKind'} if pair else {'tool', 'reference', 'input', 'output', 'resampling', 'dataKind', 'coverage'}
    require(tool in ('raster.prepare_pair', 'raster.warp_to_grid') and set(request) == fields, 'CONTRACT', 'Unexpected grid request fields')
    require(request['resampling'] in ('nearest', 'bilinear') and request['dataKind'] in ('continuous', 'categorical') and not (request['dataKind'] == 'categorical' and request['resampling'] != 'nearest'), 'RESAMPLING', 'Categorical data requires nearest; choose nearest or bilinear explicitly')
    require(request.get('mode') in ('check', 'align') if pair else request['coverage'] in ('require-full', 'allow-partial-nodata'), 'CONTRACT', 'Choose an explicit mode/coverage policy')
    for key, ceiling in {'maxFileBytes': 536870912, 'maxCells': 100000000, 'memoryBytes': 4294967296, 'maxBands': 32, 'maxTempBytes': 4294967296, 'warpMemoryBytes': 268435456}.items():
        require(type(limits.get(key)) is int and 0 < limits[key] <= ceiling, 'CONTRACT', 'Invalid budget: ' + key)
    require(268435456 <= limits['memoryBytes'] and 1048576 <= limits['warpMemoryBytes'] <= limits['memoryBytes'] // 4, 'CONTRACT', 'Inconsistent memory budgets')
    tolerance = limits['gridTolerancePixels']
    require(isinstance(tolerance, (int, float)) and 0 <= tolerance <= 0.000001, 'CONTRACT', 'Grid tolerance must be in [0, 1e-6] pixels')
    output = relative(request['output'])
    authorized(job['root'], output, job['trustedRoots'])
    target_name = d.relative(request['target'] if pair else request['input'])
    ref_name = d.relative(request['reference'])
    with ExitStack() as stack, tempfile.TemporaryDirectory(prefix='grid-', dir=job.get('tempRoot')) as private_name:
        private = Path(private_name)
        for name in ('reference', 'target'):
            (private / name).mkdir(mode=0o700)
        with ExitStack() as preflight:
            root_fd = d.open_dir(job['root'], preflight)
            source_bytes = 0
            for value in (ref_name, target_name):
                authorized(job['root'], value, job['trustedRoots'])
                names = [value, value[:-4] + '.hdr'] if value.lower().endswith('.dat') else [value]
                for name in names:
                    _, st = d.open_source(root_fd, name, preflight)
                    source_bytes += st.st_size
            require(source_bytes * 2 + 1048576 <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Snapshot storage admission exceeds temporary budget')
        ref, ref_path, verify_ref = snapshot(job, ref_name, private / 'reference', stack)
        src, src_path, verify_src = snapshot(job, target_name, private / 'target', stack)
        rds, sds = open_raster(ref_path, ref), open_raster(src_path, src)
        stack.callback(rds.Close); stack.callback(sds.Close)
        validate_grid(ref, rds, limits); dtype = validate_grid(src, sds, limits)
        cells = ref['width'] * ref['height'] * src['bandCount']
        output_bytes = cells * (gdal.GetDataTypeSize(dtype) // 8)
        require(cells <= limits['maxCells'] and output_bytes <= limits['maxFileBytes'], 'OUTPUT_SIZE', 'Output exceeds cell/byte budget')
        # Source snapshots, geometric masks, output, readback snapshot and metadata reserve.
        estimated = sum(f['size'] for desc in (ref, src) for f in desc['files']) + src['width'] * src['height'] + ref['width'] * ref['height'] + output_bytes * 3 + 1048576
        require(estimated <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Temporary storage budget exceeded')
        require(ref['width'] * max(8 * src['bandCount'], 1) <= limits['memoryBytes'] // 8, 'OUTPUT_SIZE', 'Readback row exceeds memory budget')
        aligned = same_grid(ref, src, tolerance)
        if pair:
            require(same_crs(ref, src), 'CRS_MISMATCH_UNSUPPORTED', 'prepare_pair requires same CRS; use warp_to_grid for reprojection')
            require(ref['bandCount'] == src['bandCount'] and [b['dataType'] for b in ref['bands']] == [b['dataType'] for b in src['bands']], 'UNSUPPORTED_LAYOUT', 'Pair band layouts must agree')
            require([b['noData'] for b in ref['bands']] == [b['noData'] for b in src['bands']], 'NODATA_MISMATCH_UNSUPPORTED', 'Pair NoData declarations must agree')
            require(request['mode'] != 'check' or aligned, 'GRID_MISMATCH', 'Pair grids differ')
        cov = coverage_dataset(sds, ref, private, limits)
        stack.callback(cov.Close)
        covered = count_valid(cov)[0]
        total = ref['width'] * ref['height']
        require(covered > 0, 'NO_OVERLAP', 'Source does not overlap the reference pixel centers')
        require(covered == total or not pair and request['coverage'] == 'allow-partial-nodata', 'PARTIAL_COVERAGE_UNSUPPORTED', 'Reference is not fully covered; select explicit partial NoData policy in warp_to_grid')
        if pair:
            a, b = ref['bounds'], src['bounds']
            require(b[0] <= a[0] and b[1] <= a[1] and b[2] >= a[2] and b[3] >= a[3], 'PARTIAL_COVERAGE_UNSUPPORTED', 'prepare_pair requires full reference outer-extent coverage')
        create_image = not pair or not aligned
        nd = src['bands'][0]['noData']
        require(not create_image or covered == total or nd is not None, 'NODATA_REQUIRED', 'Partial output requires declared source NoData; implicit valid zero is forbidden')
        parent_value, _, leaf = output.rpartition('/')
        parent_path = os.path.join(job['root'], parent_value) if parent_value else job['root']
        parent = d.open_dir(parent_path, stack)
        parent_identity = os.fstat(parent)
        try:
            os.stat(leaf, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Refusal('OUTPUT_EXISTS', 'Output directory already exists')
        # Stage in the authorized destination filesystem; cleanup remains fd-anchored.
        staged_path = Path(tempfile.mkdtemp(prefix='.raster-grid-', dir=f'/proc/self/fd/{parent}'))
        staged_leaf = staged_path.name
        published = False
        try:
            prepared = None
            output_files = []
            if create_image:
                image = staged_path / 'image.tif'
                out = gdal.GetDriverByName('GTiff').Create(str(image), ref['width'], ref['height'], src['bandCount'], dtype, options=['COMPRESS=NONE', 'BIGTIFF=IF_SAFER'])
                out.SetGeoTransform(ref['transform']); out.SetProjection(ref['crsWkt'])
                for i, meta in enumerate(src['bands'], 1):
                    band = out.GetRasterBand(i)
                    if nd is not None:
                        band.SetNoDataValue(float('nan') if nd == 'NaN' else nd)
                        band.Fill(float('nan') if nd == 'NaN' else nd)
                    else:
                        band.Fill(0)
                    band.SetDescription(meta['description'])
                    if meta['unit'] is not None: band.SetUnitType(meta['unit'])
                    if meta['scale'] is not None: band.SetScale(meta['scale'])
                    if meta['offset'] is not None: band.SetOffset(meta['offset'])
                try:
                    result = gdal.Warp(out, sds, resampleAlg='near' if request['resampling'] == 'nearest' else 'bilinear', warpMemoryLimit=limits['warpMemoryBytes'], multithread=False, errorThreshold=0, warpOptions=['INIT_DEST=NO_DATA' if nd is not None else 'INIT_DEST=0', 'NUM_THREADS=1'])
                    require(result == 1, 'WARP_FAILED', 'GDAL Warp did not complete')
                    out.FlushCache()
                finally:
                    out.Close()
                require(image.stat().st_size <= limits['maxFileBytes'], 'OUTPUT_SIZE', 'Encoded output exceeds byte budget')
                prepared = d.describe(image, limits, None, None, None)
                require(same_grid(ref, prepared, 0), 'OUTPUT_GRID_QC', 'Output grid differs from exact template')
                for expected, actual in zip(src['bands'], prepared['bands']):
                    require(all(expected[k] == actual[k] for k in ('noData', 'scale', 'offset', 'unit', 'description', 'dataType')), 'OUTPUT_NODATA_QC', 'Output band metadata changed')
                readback = open_raster(image, prepared)
                try:
                    valid = count_valid(readback)
                    # Decode every output row, not just metadata/probes.
                    for band in range(1, readback.RasterCount + 1):
                        for row in range(readback.RasterYSize):
                            require(readback.GetRasterBand(band).ReadRaster(0, row, readback.RasterXSize, 1) is not None, 'OUTPUT_GRID_QC', 'Output pixel readback failed')
                finally:
                    readback.Close()
                require(all(v > 0 for v in valid), 'NO_VALID_PIXELS', 'Output contains an empty valid band')
                with image.open('rb') as stream:
                    sha = hashlib.file_digest(stream, 'sha256').hexdigest()
                output_files.append({'path': output + '/image.tif', 'sha256': sha, 'size': image.stat().st_size})
            else:
                valid = count_valid(sds)
                require(all(v > 0 for v in valid), 'NO_VALID_PIXELS', 'Input contains an empty valid band')
            verify_ref(); verify_src()
            qc = {'GRID_ALIGNED': True, 'CONTENT_REGISTRATION': 'UNVERIFIED', 'RADIOMETRY': 'UNKNOWN', 'VALID_PIXEL_MASK': 'UNVERIFIED', 'coveredPixelCenters': covered, 'referencePixels': total, 'coverageFraction': covered / total, 'validPixelsPerBand': valid}
            receipt = {'success': True, 'tool': tool, 'plugin': 'gis-raster-grid', 'pluginVersion': '1.0.0', 'variant': 'gdal', 'execution': 'WARPED_TO_REFERENCE' if create_image else 'ALREADY_GRID_ALIGNED', 'imageCreated': create_image, 'reference': ref, 'target': src, 'prepared': prepared, 'qc': qc, 'warnings': ['REGISTRATION_UNVERIFIED', 'RADIOMETRY_UNVERIFIED', 'ACQUISITION_DATE_UNVERIFIED', 'CLOUD_SHADOW_MASK_UNAVAILABLE', 'FOREST_MASK_UNAVAILABLE'], 'limitations': ['NORTH_UP_SCALAR_ONLY', 'EXPLICIT_MASKS_UNSUPPORTED', 'COVERAGE_COUNTS_PIXEL_CENTERS', 'SCIENCE_UNVERIFIED'], 'backend': {'name': 'GDAL', 'version': gdal.VersionInfo('RELEASE_NAME'), 'projVersion': '.'.join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)), 'axisOrder': 'traditional GIS XY', 'network': 'disabled'}, 'output': {'directory': output, 'image': output + '/image.tif' if create_image else None, 'qc': output + '/qc.json', 'manifest': output + '/manifest.json'}, 'files': output_files, 'parameters': request, 'startedAt': started, 'completedAt': time.time(), 'context': job.get('context', {})}
            require(len(json.dumps(receipt, allow_nan=False, separators=(',', ':')).encode('utf-8')) <= 524288, 'OUTPUT_SIZE', 'Receipt exceeds protocol budget; reduce source metadata')
            for name, value in [('qc.json', qc), ('manifest.json', receipt)]:
                path = staged_path / name
                path.write_text(json.dumps(value, allow_nan=False, separators=(',', ':')) + '\n')
                os.chmod(path, 0o600)
            require(sum(p.stat().st_size for folder in (private, staged_path) for p in folder.rglob('*') if p.is_file()) <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Publication storage budget exceeded')
            with ExitStack() as check:
                now = d.open_dir(parent_path, check)
                require(d.identity(os.fstat(now))[:2] == d.identity(parent_identity)[:2], 'CHANGED', 'Output parent changed')
            for p in staged_path.iterdir():
                with p.open('rb') as stream: os.fsync(stream.fileno())
            require(not job.get('_cancelled', [False])[0] and not (Path(job['tempRoot']) / 'cancelled').exists(), 'CANCELLED', 'Interrupted before publication')
            no_replace(parent, staged_leaf, leaf)
            published = True
            os.fsync(parent)
            # Receipt hashes bind delivered bytes; rename preserves the checked inode.
            if create_image:
                with os.fdopen(os.open(leaf + '/image.tif', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent), 'rb') as delivered:
                    require(hashlib.file_digest(delivered, 'sha256').hexdigest() == output_files[0]['sha256'], 'PUBLICATION_UNKNOWN', 'Delivered output changed; inspect receipt before reuse')
            return receipt
        finally:
            if not published:
                shutil.rmtree(staged_path)


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--job', required=True); args = parser.parse_args()
    try:
        job = json.loads(Path(args.job).read_text())
        for key in ('GDAL_DRIVER_PATH', 'GDAL_PYTHON_DRIVER_PATH'):
            os.environ[key] = 'disable'
        os.environ['OPENBLAS_NUM_THREADS'] = '1'
        os.environ['OMP_NUM_THREADS'] = '1'
        cancelled = [False]
        job['_cancelled'] = cancelled
        def interrupted(signum, frame):
            cancelled[0] = True
            raise Refusal('CANCELLED', 'Worker interrupted; inspect output manifest before retry')
        signal.signal(signal.SIGTERM, interrupted)
        memory = job['limits']['memoryBytes']
        require(type(memory) is int and 268435456 <= memory <= 4294967296, 'CONTRACT', 'Invalid memory budget')
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        resource.setrlimit(resource.RLIMIT_FSIZE, (job['limits']['maxTempBytes'], job['limits']['maxTempBytes']))
        from osgeo import gdal, osr
        gdal.UseExceptions(); osr.UseExceptions()
        adjacent('runtime').deny_network()
        result = operate(job)
    except Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except OSError as error:
        result = {'success': False, 'code': {errno.ENOENT: 'NOT_FOUND', errno.EACCES: 'PERMISSION', errno.EPERM: 'PERMISSION', errno.ELOOP: 'SYMLINK', errno.ENOTDIR: 'NOT_FILE'}.get(error.errno, 'WARP_FAILED'), 'message': 'Grid operation could not access a required resource'}
    except Exception as error:
        result = {'success': False, 'code': 'WARP_FAILED', 'message': 'Grid operation failed: ' + type(error).__name__}
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
