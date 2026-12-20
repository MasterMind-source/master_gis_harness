"""Grid preparation and polygon clipping with verified directory publication."""
from contextlib import ExitStack, contextmanager
import errno, hashlib, json, math, os, resource, shutil, signal, tempfile, time
from pathlib import Path

def validate_grid(desc, dataset, limits, runtime, *, clip=False):
    from osgeo import gdal
    require = runtime.require
    require(desc['crsWkt'] and desc['transform'], 'CRS_OR_GRID_UNKNOWN', 'CRS and affine transform are required')
    gt = desc['transform']
    require(clip or gt[2] == gt[4] == 0 and gt[1] > 0 and gt[5] < 0, 'UNSUPPORTED_GRID', 'Only north-up, non-rotated grids are supported')
    require(desc['bandCount'] <= limits['maxBands'], 'INPUT_SIZE', 'Band budget exceeded')
    require(not dataset.GetGCPCount() and not dataset.GetMetadata('RPC') and not dataset.GetMetadata('GEOLOCATION'), 'UNSUPPORTED_GRID', 'GCP/RPC/geolocation grids are unsupported')
    types = []
    for index in range(1, dataset.RasterCount + 1):
        band = dataset.GetRasterBand(index)
        require(band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA) or clip and band.GetMaskFlags() == gdal.GMF_PER_DATASET, 'EXPLICIT_MASK_WARP_UNSUPPORTED', 'Explicit masks and alpha bands are unsupported')
        require(band.GetColorInterpretation() in (gdal.GCI_Undefined, gdal.GCI_GrayIndex) and band.GetColorTable() is None, 'UNSUPPORTED_LAYOUT', 'Only scalar unpaletted bands are supported')
        require(band.DataType in (gdal.GDT_Byte, gdal.GDT_Int16, gdal.GDT_UInt16, gdal.GDT_Int32, gdal.GDT_UInt32, gdal.GDT_Float32, gdal.GDT_Float64), 'UNSUPPORTED_LAYOUT', 'Unsupported scalar datatype')
        columns, rows = band.GetBlockSize()
        require(columns * rows * max(8, gdal.GetDataTypeSize(band.DataType) // 8) <= limits['memoryBytes'] // 8,
                'INPUT_SIZE', 'Source decode block exceeds memory budget')
        types.append(band.DataType)
    require(len(set(types)) == 1, 'UNSUPPORTED_LAYOUT', 'Band datatypes must agree')
    nodata_values = [band['noData'] for band in desc['bands']]
    require(all(value == nodata_values[0] for value in nodata_values) and all(value is None or isinstance(value, (int, float)) and math.isfinite(value) or value == 'NaN' for value in nodata_values), 'NODATA_MISMATCH_UNSUPPORTED', 'NoData must be identical across bands and finite or NaN')
    return types[0]

def decoded_evidence(job, runtime, *descriptors):
    sources = job.get('decodedSources', [])
    observed = {desc['path']: desc['files'][0]['sha256'] for desc in descriptors if desc['driver'] == 'GTiff'}
    runtime.require(all(source['artifact_kind'] == 'geotiff' and observed.get(source['path']) == source['sha256']
                        for source in sources), 'DECODED_SOURCE_CHANGED', 'Decoded GeoTIFF differs from its supplied SHA-256')
    return {'decodedSources': sources} if sources else {}


def operate(job, runtime):
    """Return a verified receipt; failures before publication leave no consumable output."""
    from osgeo import gdal, osr
    d = runtime
    require = runtime.require
    gdal.UseExceptions(); osr.UseExceptions()
    require(not (Path(job['tempRoot']) / 'cancelled').exists(), 'CANCELLED', 'Operation cancelled before input access')
    started = time.time()
    request, limits = job['request'], job['limits']
    tool = request.get('tool')
    for key, ceiling in {'maxFileBytes': 536870912, 'maxCells': 100000000, 'memoryBytes': 4294967296, 'maxBands': 32, 'maxTempBytes': 4294967296, 'warpMemoryBytes': 268435456}.items():
        require(type(limits.get(key)) is int and 0 < limits[key] <= ceiling, 'CONTRACT', 'Invalid budget: ' + key)
    require(268435456 <= limits['memoryBytes'] and 1048576 <= limits['warpMemoryBytes'] <= limits['memoryBytes'] // 4, 'CONTRACT', 'Inconsistent memory budgets')
    tolerance = limits['gridTolerancePixels']
    require(isinstance(tolerance, (int, float)) and 0 <= tolerance <= 0.000001, 'CONTRACT', 'Grid tolerance must be in [0, 1e-6] pixels')
    if tool == 'raster.clip_by_polygon':
        try:
            return clip_polygon(job, runtime, started)
        except runtime.Refusal:
            raise
        except (RuntimeError, ImportError, MemoryError) as error:
            raise runtime.Refusal('CLIP_FAILED', 'Polygon clipping failed. Check GDAL, NumPy, input files and memory limits') from error
    pair = tool == 'raster.prepare_pair'
    fields = {'tool', 'reference', 'target', 'output', 'mode', 'resampling', 'dataKind'} if pair else {'tool', 'reference', 'input', 'output', 'resampling', 'dataKind', 'coverage'}
    require(tool in ('raster.prepare_pair', 'raster.warp_to_grid') and set(request) == fields, 'CONTRACT', 'Unexpected grid request fields')
    require(request['resampling'] in ('nearest', 'bilinear') and request['dataKind'] in ('continuous', 'categorical') and not (request['dataKind'] == 'categorical' and request['resampling'] != 'nearest'), 'RESAMPLING', 'Categorical data requires nearest; choose nearest or bilinear explicitly')
    require(request.get('mode') in ('check', 'align') if pair else request['coverage'] in ('require-full', 'allow-partial-nodata'), 'CONTRACT', 'Choose an explicit mode/coverage policy')
    output = runtime.relative(request['output'])
    runtime.authorized(job['root'], output, job['trustedRoots'])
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
                runtime.authorized(job['root'], value, job['trustedRoots'])
                names = [value, value[:-4] + '.hdr'] if value.lower().endswith('.dat') else [value]
                for name in names:
                    _, st = d.open_source(root_fd, name, preflight)
                    source_bytes += st.st_size
            require(source_bytes * 2 + 1048576 <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Snapshot storage admission exceeds temporary budget')
        ref, ref_path, verify_ref = runtime.snapshot(job, ref_name, private / 'reference', stack)
        src, src_path, verify_src = runtime.snapshot(job, target_name, private / 'target', stack)
        evidence = decoded_evidence(job, runtime, ref, src)
        rds, sds = runtime.open_raster(ref_path, ref), runtime.open_raster(src_path, src)
        stack.callback(rds.Close); stack.callback(sds.Close)
        validate_grid(ref, rds, limits, runtime); dtype = validate_grid(src, sds, limits, runtime)
        cells = ref['width'] * ref['height'] * src['bandCount']
        output_bytes = cells * (gdal.GetDataTypeSize(dtype) // 8)
        require(cells <= limits['maxCells'] and output_bytes <= limits['maxFileBytes'], 'OUTPUT_SIZE', 'Output exceeds cell/byte budget')
        # Source snapshots, geometric masks, output, readback snapshot and metadata reserve.
        estimated = sum(f['size'] for desc in (ref, src) for f in desc['files']) + src['width'] * src['height'] + ref['width'] * ref['height'] + output_bytes * 3 + 1048576
        require(estimated <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Temporary storage budget exceeded')
        aligned = runtime.same_grid(ref, src, tolerance)
        if pair:
            require(runtime.same_crs(ref, src), 'CRS_MISMATCH_UNSUPPORTED', 'prepare_pair requires same CRS; use warp_to_grid for reprojection')
            require(ref['bandCount'] == src['bandCount'] and [b['dataType'] for b in ref['bands']] == [b['dataType'] for b in src['bands']], 'UNSUPPORTED_LAYOUT', 'Pair band layouts must agree')
            require([b['noData'] for b in ref['bands']] == [b['noData'] for b in src['bands']], 'NODATA_MISMATCH_UNSUPPORTED', 'Pair NoData declarations must agree')
            require(request['mode'] != 'check' or aligned, 'GRID_MISMATCH', 'Pair grids differ')
        cov = runtime.coverage_dataset(sds, ref, private, limits)
        stack.callback(cov.Close)
        covered = runtime.count_valid(cov)[0]
        total = ref['width'] * ref['height']
        require(covered > 0, 'NO_OVERLAP', 'Source does not overlap the reference pixel centers')
        require(covered == total or not pair and request['coverage'] == 'allow-partial-nodata', 'PARTIAL_COVERAGE_UNSUPPORTED', 'Reference is not fully covered; select explicit partial NoData policy in warp_to_grid')
        if pair:
            a, b = ref['bounds'], src['bounds']
            require(b[0] <= a[0] and b[1] <= a[1] and b[2] >= a[2] and b[3] >= a[3], 'PARTIAL_COVERAGE_UNSUPPORTED', 'prepare_pair requires full reference outer-extent coverage')
        create_image = not pair or not aligned
        nd = src['bands'][0]['noData']
        require(not create_image or covered == total or nd is not None, 'NODATA_REQUIRED', 'Partial output requires declared source NoData; implicit valid zero is forbidden')
        with publication(job, runtime, private, stack) as (staged_path, result_receipt):
            prepared = None
            output_files = []
            if create_image:
                image = staged_path / 'image.tif'
                out = gdal.GetDriverByName('GTiff').Create(str(image), ref['width'], ref['height'], src['bandCount'], dtype, options=['TILED=YES', 'COMPRESS=NONE', 'BIGTIFF=IF_SAFER'])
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
                prepared = runtime.describe(image, limits, None, None, None)
                require(runtime.same_grid(ref, prepared, 0), 'OUTPUT_GRID_QC', 'Output grid differs from exact template')
                for expected, actual in zip(src['bands'], prepared['bands']):
                    require(all(expected[k] == actual[k] for k in ('noData', 'scale', 'offset', 'unit', 'description', 'dataType')), 'OUTPUT_NODATA_QC', 'Output band metadata changed')
                readback = runtime.open_raster(image, prepared)
                try:
                    valid = runtime.count_valid(readback)
                    for index in range(1, readback.RasterCount + 1):
                        band = readback.GetRasterBand(index)
                        for window in runtime.iter_windows(readback.RasterXSize, readback.RasterYSize):
                            require(band.ReadRaster(*window) is not None, 'OUTPUT_GRID_QC', 'Output pixel readback failed')
                finally:
                    readback.Close()
                require(all(v > 0 for v in valid), 'NO_VALID_PIXELS', 'Output contains an empty valid band')
                with image.open('rb') as stream:
                    sha = hashlib.file_digest(stream, 'sha256').hexdigest()
                output_files.append({'path': output + '/image.tif', 'sha256': sha, 'size': image.stat().st_size})
            else:
                valid = runtime.count_valid(sds)
                require(all(v > 0 for v in valid), 'NO_VALID_PIXELS', 'Input contains an empty valid band')
            verify_ref(); verify_src()
            qc = {'GRID_ALIGNED': True, 'CONTENT_REGISTRATION': 'UNVERIFIED', 'RADIOMETRY': 'UNKNOWN', 'VALID_PIXEL_MASK': 'UNVERIFIED', 'coveredPixelCenters': covered, 'referencePixels': total, 'coverageFraction': covered / total, 'validPixelsPerBand': valid}
            receipt = {'success': True, 'tool': tool, 'plugin': 'gis-raster-grid', 'pluginVersion': '1.0.0', 'variant': 'gdal', 'execution': 'WARPED_TO_REFERENCE' if create_image else 'ALREADY_GRID_ALIGNED', 'imageCreated': create_image, 'reference': ref, 'target': src, 'prepared': prepared, 'qc': qc, 'warnings': ['REGISTRATION_UNVERIFIED', 'RADIOMETRY_UNVERIFIED', 'ACQUISITION_DATE_UNVERIFIED', 'CLOUD_SHADOW_MASK_UNAVAILABLE', 'FOREST_MASK_UNAVAILABLE'], 'limitations': ['NORTH_UP_SCALAR_ONLY', 'EXPLICIT_MASKS_UNSUPPORTED', 'COVERAGE_COUNTS_PIXEL_CENTERS', 'SCIENCE_UNVERIFIED'], 'backend': {'name': 'GDAL', 'version': gdal.VersionInfo('RELEASE_NAME'), 'projVersion': '.'.join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)), 'axisOrder': 'traditional GIS XY', 'network': 'disabled'}, 'output': {'directory': output, 'image': output + '/image.tif' if create_image else None, 'qc': output + '/qc.json', 'manifest': output + '/manifest.json'}, 'files': output_files, 'parameters': request, 'startedAt': started, 'completedAt': time.time(), 'context': job.get('context', {})}
            receipt.update(evidence)
            result_receipt.update(receipt)
        return receipt


@contextmanager
def publication(job, runtime, private, stack):
    """Commit all checked files together or remove the destination-local staging directory."""
    d, require = runtime, runtime.require
    output, limits = job['request']['output'], job['limits']
    parent_value, _, leaf = output.rpartition('/')
    parent_path = os.path.join(job['root'], parent_value) if parent_value else job['root']
    parent = d.open_dir(parent_path, stack)
    parent_identity = os.fstat(parent)
    try:
        os.stat(leaf, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise runtime.Refusal('OUTPUT_EXISTS', 'Output directory already exists')
    # Stage in the authorized destination filesystem; cleanup remains fd-anchored.
    staged_path = Path(tempfile.mkdtemp(prefix='.raster-grid-', dir=f'/proc/self/fd/{parent}'))
    staged_leaf = staged_path.name
    published = False
    try:
        receipt = {}
        yield staged_path, receipt
        qc = receipt['qc']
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
        runtime.no_replace(parent, staged_leaf, leaf)
        published = True
        os.fsync(parent)
        for record in receipt['files']:
            name = Path(record['path']).name
            with os.fdopen(os.open(leaf + '/' + name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent), 'rb') as delivered:
                require(hashlib.file_digest(delivered, 'sha256').hexdigest() == record['sha256'], 'PUBLICATION_UNKNOWN', 'Delivered output changed; inspect receipt before reuse')
    finally:
        if not published:
            shutil.rmtree(staged_path)


def main(job_path,runtime):
    try:
        job = json.loads(Path(job_path).read_text())
        for key in ('GDAL_DRIVER_PATH', 'GDAL_PYTHON_DRIVER_PATH'):
            os.environ[key] = 'disable'
        os.environ['OPENBLAS_NUM_THREADS'] = '1'
        os.environ['OMP_NUM_THREADS'] = '1'
        cancelled = [False]
        job['_cancelled'] = cancelled
        def interrupted(signum, frame):
            cancelled[0] = True
            raise runtime.Refusal('CANCELLED', 'Worker interrupted; inspect output manifest before retry')
        signal.signal(signal.SIGTERM, interrupted)
        memory = job['limits']['memoryBytes']
        runtime.require(type(memory) is int and 268435456 <= memory <= 4294967296, 'CONTRACT', 'Invalid memory budget')
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = memory
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        resource.setrlimit(resource.RLIMIT_FSIZE, (job['limits']['maxTempBytes'], job['limits']['maxTempBytes']))
        from osgeo import gdal, osr
        gdal.UseExceptions(); osr.UseExceptions()
        runtime.deny_network()
        result = operate(job,runtime)
    except runtime.Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except OSError as error:
        result = {'success': False, 'code': {errno.ENOENT: 'NOT_FOUND', errno.EACCES: 'PERMISSION', errno.EPERM: 'PERMISSION', errno.ELOOP: 'SYMLINK', errno.ENOTDIR: 'NOT_FILE'}.get(error.errno, 'WARP_FAILED'), 'message': 'Grid operation could not access a required resource'}
    except Exception as error:
        result = {'success': False, 'code': 'WARP_FAILED', 'message': 'Grid operation failed: ' + type(error).__name__}
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


def vector_snapshot(job, runtime, private, stack):
    """Open only a private, byte-verified GeoPackage without a pending SQLite journal."""
    from osgeo import gdal
    name, limits = job['request']['polygon'], job['limits']
    runtime.authorized(job['root'], name, job['trustedRoots'])
    runtime.require(name.lower().endswith('.gpkg'), 'PATH', 'Supply a single-layer .gpkg')
    root = runtime.open_dir(job['root'], stack)

    def standalone(fd):
        for suffix in ('-wal', '-shm', '-journal'):
            try:
                os.stat(name + suffix, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise runtime.Refusal('INVALID_POLYGON', 'Close and checkpoint the GeoPackage before clipping')

    fd, original = runtime.open_source(root, name, stack)
    standalone(root)
    runtime.require(original.st_nlink == 1, 'UNSUPPORTED_LAYOUT', 'Hard-linked sources are unsupported')
    runtime.require(0 < original.st_size <= limits['maxFileBytes'], 'INPUT_SIZE', 'GeoPackage exceeds byte budget or is empty')
    path = private / 'polygon.gpkg'
    with path.open('xb') as stream:
        digest = runtime.digest(fd, stream, original.st_size)
    runtime.require(runtime.identity(original) == runtime.identity(os.fstat(fd)), 'CHANGED', 'Polygon changed during snapshot')

    def verify():
        with ExitStack() as check:
            current = runtime.open_dir(job['root'], check)
            source, before = runtime.open_source(current, name, check)
            standalone(current)
            runtime.require(runtime.identity(original) == runtime.identity(before) and
                            runtime.digest(source, limit=original.st_size) == digest and
                            runtime.identity(original) == runtime.identity(os.fstat(fd)), 'CHANGED', 'Polygon input changed')

    try:
        vector = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY,
                             allowed_drivers=['GPKG'], open_options=['IMMUTABLE=YES'])
    except RuntimeError as error:
        raise runtime.Refusal('INVALID_POLYGON', 'Cannot open the GeoPackage') from error
    stack.callback(vector.Close)
    runtime.require(vector.GetLayerCount() == 1, 'INVALID_POLYGON', 'Supply exactly one polygon layer')
    return vector.GetLayer(0), {'path': name, 'size': original.st_size, 'sha256': digest}, verify


def polygon_window(layer, src, info, crop, runtime):
    """Validate every part and compute an outward-rounded, source-relative pixel window."""
    from osgeo import gdal
    crs = layer.GetSpatialRef()
    runtime.require(crs and runtime.same_crs(src, {'crsWkt': crs.ExportToWkt()}),
                    'CRS_MISMATCH_UNSUPPORTED', 'Declare the same CRS for the polygons and raster')
    w, h = src['width'], src['height']
    left, top, right, bottom = (w, h, 0, 0) if crop else (0, 0, w, h)
    gt = src['transform']
    inv = gdal.InvGeoTransform(gt) if crop else None
    parts = holes = 0
    for feature in layer:
        geom = feature.GetGeometryRef()
        runtime.require(geom and geom.GetGeometryName() in ('POLYGON', 'MULTIPOLYGON') and
                        not geom.IsEmpty() and geom.IsValid(), 'INVALID_POLYGON', 'Expected valid nonempty Polygon or MultiPolygon features')
        for part in ([geom] if geom.GetGeometryName() == 'POLYGON' else geom):
            runtime.require(not part.IsEmpty(), 'INVALID_POLYGON', 'Empty polygon part')
            parts += 1
            holes += part.GetGeometryCount() - 1
            if crop:
                ring = part.GetGeometryRef(0)
                for i in range(ring.GetPointCount()):
                    col, row = gdal.ApplyGeoTransform(inv, ring.GetX(i), ring.GetY(i))
                    left, top = min(left, math.floor(col)), min(top, math.floor(row))
                    right, bottom = max(right, math.ceil(col)), max(bottom, math.ceil(row))
    runtime.require(parts, 'INVALID_POLYGON', 'Empty polygon layer')
    info.update(parts=parts, holes=holes)
    x, y = max(0, left), max(0, top)
    width, height = min(w, right) - x, min(h, bottom) - y
    runtime.require(width > 0 and height > 0, 'NO_OVERLAP', 'Polygon is outside the source grid')
    transform = gt.copy()
    transform[0], transform[3] = gdal.ApplyGeoTransform(gt, x, y)
    return x, y, dict(width=width, height=height, transform=transform, crsWkt=src['crsWkt'])


def clip_pixels(source, mask, image, grid, x, y, nd, step, runtime, *, verify):
    """Write or compare bounded windows, preserving valid samples and the intersection of both masks."""
    import numpy as np
    from osgeo import gdal
    width, height = grid['width'], grid['height']
    valid = [0] * source.RasterCount
    covered = 0
    internal = nd is None or source.GetRasterBand(1).GetMaskFlags() == gdal.GMF_PER_DATASET
    if internal and not verify:
        gdal.SetConfigOption('GDAL_TIFF_INTERNAL_MASK', 'YES')
        image.CreateMaskBand(gdal.GMF_PER_DATASET)
    fill = float('nan') if nd == 'NaN' else nd if nd is not None else 0
    for row in range(0, height, step):
        rows = min(step, height - row)
        inside = mask.ReadAsArray(0, row, width, rows)
        runtime.require(inside.max() <= 1, 'OUTPUT_GRID_QC', 'Geometry mask must contain only 0 and 1')
        covered += int(inside.sum())
        for i in range(source.RasterCount):
            band, dest = source.GetRasterBand(i + 1), image.GetRasterBand(i + 1)
            data = band.ReadAsArray(x, y + row, width, rows)
            keep = (band.GetMaskBand().ReadAsArray(x, y + row, width, rows) != 0) & (inside != 0)
            valid[i] += int(keep.sum())
            data[inside == 0] = fill
            if verify:
                runtime.require(dest.ReadRaster(0, row, width, rows) == data.tobytes() and
                                np.array_equal(dest.GetMaskBand().ReadAsArray(0, row, width, rows) != 0, keep),
                                'OUTPUT_GRID_QC', 'Clipped samples or validity differ from the source and geometry')
            else:
                dest.WriteArray(data, 0, row)
                if internal and i == 0:
                    dest.GetMaskBand().WriteArray(keep.astype(np.uint8) * 255, 0, row)
    runtime.require(covered, 'NO_OVERLAP', 'No source pixel center falls inside the polygon')
    return dict(columnOffset=x, rowOffset=y, coveredPixelCenters=covered, validPixelsPerBand=valid)


def check_sentinel(source, sentinel, step, runtime):
    """A sentinel cannot alias valid values, even beyond an optional crop."""
    import numpy as np
    from osgeo import gdal_array
    dtype = np.dtype(gdal_array.GDALTypeCodeToNumericTypeCode(source.GetRasterBand(1).DataType))
    try:
        exact = type(sentinel) in (float, int) and math.isfinite(sentinel) and dtype.type(sentinel).item() == sentinel
    except (OverflowError, ValueError):
        exact = False
    runtime.require(exact, 'INVALID_SENTINEL', 'Choose a finite sentinel exactly representable by the raster type')
    for i in range(1, source.RasterCount + 1):
        band = source.GetRasterBand(i)
        for row in range(0, source.RasterYSize, step):
            window = (0, row, source.RasterXSize, min(step, source.RasterYSize - row))
            runtime.require(not np.any((band.ReadAsArray(*window) == sentinel) & (band.GetMaskBand().ReadAsArray(*window) != 0)),
                            'INVALID_SENTINEL', 'Sentinel conflicts with valid source data. Omit it to use a mask')


def clip_polygon(job, runtime, started):
    from osgeo import gdal, osr
    request, limits = job['request'], job['limits']
    require = runtime.require
    fields = {'tool', 'input', 'polygon', 'output'}
    require(fields <= request.keys() <= fields | {'cropToBounds', 'writeMask', 'sentinel'} and
            all(type(request.get(key, False)) is bool for key in ('cropToBounds', 'writeMask')),
            'CONTRACT', 'Expected input, polygon, output and optional cropToBounds, writeMask or sentinel')
    output = request['output']
    for key in ('output', 'input', 'polygon'):
        runtime.authorized(job['root'], request[key], job['trustedRoots'])
    with tempfile.TemporaryDirectory(prefix='clip-', dir=job['tempRoot']) as directory, ExitStack() as stack:
        private = Path(directory)
        root = runtime.open_dir(job['root'], stack)
        names = [request['input'], request['polygon']]
        if names[0].lower().endswith('.dat'):
            names.append(names[0][:-4] + '.hdr')
        with ExitStack() as preflight:
            size = sum(runtime.open_source(root, name, preflight)[1].st_size for name in names)
        require(size + 1048576 <= limits['maxTempBytes'], 'OUTPUT_SIZE', 'Snapshot storage exceeds temporary budget')
        src, path, verify_src = runtime.snapshot(job, request['input'], private, stack)
        source = runtime.open_raster(path, src)
        stack.callback(source.Close)
        dtype = validate_grid(src, source, limits, runtime, clip=True)
        layer, polygon, verify_polygon = vector_snapshot(job, runtime, private, stack)
        size = polygon['size'] + sum(f['size'] for f in src['files'])
        x, y, grid = polygon_window(layer, src, polygon, request.get('cropToBounds', False), runtime)
        w, h = grid['width'], grid['height']
        raw = w * h * src['bandCount'] * (gdal.GetDataTypeSize(dtype) // 8)
        require(raw <= limits['maxFileBytes'] and size + 3 * raw + 2 * w * h + 1048576 <= limits['maxTempBytes'],
                'OUTPUT_SIZE', 'Clipped image and masks exceed output or temporary budget')
        # Reserve at most one eighth of the worker budget for each decoded window.
        step = max(1, limits['memoryBytes'] // (8 * 8 * src['width']))
        nd = src['bands'][0]['noData']
        if 'sentinel' in request:
            require(nd is None, 'INVALID_SENTINEL', 'Keep the declared source NoData and omit sentinel')
            nd = request['sentinel']
            check_sentinel(source, nd, step, runtime)
        write_mask = request.get('writeMask', False) or nd is None
        evidence = decoded_evidence(job, runtime, src)
        with publication(job, runtime, private, stack) as (stage, receipt):
            image = stage / 'image.tif'
            mask = (stage if write_mask else private) / 'mask.tif'
            driver = gdal.GetDriverByName('GTiff')
            with driver.Create(str(mask), w, h, 1, gdal.GDT_Byte) as geometry:
                geometry.SetGeoTransform(grid['transform'])
                geometry.SetProjection(src['crsWkt'])
                layer.ResetReading()
                require(gdal.RasterizeLayer(geometry, [1], layer, burn_values=[1], options=['ALL_TOUCHED=FALSE']) == 0,
                        'CLIP_FAILED', 'Cannot rasterize polygon centers')
            with gdal.Open(str(mask)) as geometry:
                require(geometry.GetGeoTransform() == tuple(grid['transform']) and geometry.GetSpatialRef().IsSame(source.GetSpatialRef()),
                        'OUTPUT_GRID_QC', 'Mask grid changed')
                with driver.Create(str(image), w, h, src['bandCount'], dtype) as dest:
                    dest.SetGeoTransform(grid['transform'])
                    dest.SetProjection(src['crsWkt'])
                    for i, meta in enumerate(src['bands'], 1):
                        band = dest.GetRasterBand(i)
                        if nd is not None:
                            band.SetNoDataValue(float('nan') if nd == 'NaN' else nd)
                        band.SetDescription(meta['description'])
                        if meta['unit'] is not None: band.SetUnitType(meta['unit'])
                        if meta['scale'] is not None: band.SetScale(meta['scale'])
                        if meta['offset'] is not None: band.SetOffset(meta['offset'])
                    qc = clip_pixels(source, geometry, dest, grid, x, y, nd, step, runtime, verify=False)
                prepared = runtime.describe(image, limits, None, None, None)
                require(runtime.same_grid(grid, prepared, 0) and prepared['bandCount'] == src['bandCount'], 'OUTPUT_GRID_QC', 'Clip grid changed')
                for expected, actual in zip(src['bands'], prepared['bands']):
                    require(actual['noData'] == nd and all(expected[k] == actual[k] for k in ('scale','offset','unit','description','dataType')),
                            'OUTPUT_NODATA_QC', 'Clipped band metadata changed')
                with runtime.open_raster(image, prepared) as readback:
                    require(qc == clip_pixels(source, geometry, readback, grid, x, y, nd, step, runtime, verify=True),
                            'OUTPUT_GRID_QC', 'Clip counts changed')
            files = []
            for file in ([image, mask] if write_mask else [image]):
                require(file.stat().st_size <= limits['maxFileBytes'], 'OUTPUT_SIZE', 'Encoded file exceeds byte budget')
                with file.open('rb') as stream:
                    files.append(dict(path=output + '/' + file.name, size=file.stat().st_size, sha256=hashlib.file_digest(stream, 'sha256').hexdigest()))
            require(len(list(stage.iterdir())) == len(files), 'OUTPUT_GRID_QC', 'Unexpected output sidecar')
            verify_src()
            verify_polygon()
            receipt.update(success=True, tool=request['tool'], plugin='gis-raster-grid', pluginVersion='1.0.0', variant='gdal',
                           target=src, prepared=prepared, polygon=polygon, qc=qc, files=files, parameters=request,
                           output=dict(directory=output, image=files[0]['path'], mask=files[1]['path'] if write_mask else None,
                                       qc=output + '/qc.json', manifest=output + '/manifest.json'),
                           backend=dict(name='GDAL', version=gdal.VersionInfo('RELEASE_NAME'), network='disabled', axisOrder='traditional GIS XY',
                                        projVersion='.'.join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro))),
                           startedAt=started, completedAt=time.time(), context=job.get('context', {}), **evidence)
        return receipt
