"""Bounded GDAL block algebra using shared snapshots and atomic no-replace directory publication."""
from __future__ import annotations
import argparse
from contextlib import ExitStack
import errno
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import tempfile
import time
import uuid


def adjacent(name):
    spec = importlib.util.spec_from_file_location('algebra_' + name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


expression_module = adjacent('expression')
Refusal = expression_module.ExpressionError
require = expression_module.require
TYPES = {'Byte': ('uint8', 1), 'UInt16': ('uint16', 2), 'Int16': ('int16', 3),
         'UInt32': ('uint32', 4), 'Int32': ('int32', 5), 'Float32': ('float32', 6), 'Float64': ('float64', 7)}
CEILINGS = {'maxFileBytes': 536870912, 'maxCells': 100000000, 'memoryBytes': 4294967296,
            'maxTempBytes': 4294967296, 'timeoutMs': 180000}


def fields(value, expected, label):
    require(isinstance(value, dict) and set(value) == set(expected.split()), 'SCHEMA_INVALID', 'Unexpected fields in ' + label)


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def specification(value, identified=False, mask=False):
    expected = 'id path band' if identified else 'path band'
    if mask:
        expected += ' trueValues falseValues unknownValues'
    if identified and isinstance(value, dict) and 'missingValues' in value:
        expected += ' missingValues'
        missing = value['missingValues']
        require(isinstance(missing, list) and 1 <= len(missing) <= 256 and all(finite(v) for v in missing)
                and len(set(missing)) == len(missing), 'SCHEMA_INVALID',
                'missingValues must list 1..256 distinct finite numbers')
    fields(value, expected, 'input')
    require(type(value['band']) is int and 1 <= value['band'] <= 32, 'BAND_INVALID', 'Band must be a 1-based integer up to 32')
    path = value['path']
    require(isinstance(path, str) and Path(path).suffix.lower() in ('.tif', '.tiff'), 'PATH_DENIED', 'Only relative GeoTIFF inputs are supported')
    if identified:
        require(isinstance(value['id'], str) and re.fullmatch('[a-z][a-z0-9_]{0,15}', value['id']) and value['id'] not in ('where', 'valid', 'nodata', 'and', 'or', 'not'), 'SCHEMA_INVALID', 'Input ID is invalid or reserved')
    if mask:
        codes = []
        for key in ('trueValues', 'falseValues', 'unknownValues'):
            items = value[key]
            require(isinstance(items, list) and 1 <= len(items) <= 256 and all(finite(v) for v in items), 'MASK_ENCODING_INVALID', 'Mask encodings must be finite nonempty lists of at most 256 values')
            codes.extend(items)
        require(len(set(codes)) == len(codes), 'MASK_ENCODING_INVALID', 'Mask encodings must be unique and disjoint')


def validate(request):
    """Validate the worker ingress independently of Tool JSON validation."""
    require(isinstance(request, dict), 'SCHEMA_INVALID', 'Expected an object request')
    algebra = request.get('tool') == 'raster.algebra'
    require(request.get('tool') in ('raster.algebra', 'raster.mask_reclass'), 'SCHEMA_INVALID', 'Unknown tool')
    if algebra:
        fields(request, 'tool inputs expression output outputType outputNoData maskMode explicitMask blockSize', 'algebra request')
        require(isinstance(request['inputs'], list) and 1 <= len(request['inputs']) <= 8, 'RESOURCE_LIMIT', 'Provide 1..8 inputs')
        for item in request['inputs']:
            specification(item, identified=True)
        ids = [s['id'] for s in request['inputs']]
        require(len(set(ids)) == len(ids), 'SCHEMA_INVALID', 'Input IDs must be unique')
        expr = expression_module.Expression(request['expression'], ids)
        require(type(request['blockSize']) is int and request['blockSize'] in (128, 256, 512), 'SCHEMA_INVALID', 'Unsupported block size')
        require(request['maskMode'] in ('all_inputs_valid', 'explicit_mask', 'per_input_validity'), 'SCHEMA_INVALID', 'Unknown mask mode')
        if request['maskMode'] == 'all_inputs_valid':
            require(request['explicitMask'] is None, 'SCHEMA_INVALID', 'all_inputs_valid requires null explicitMask')
        elif request['maskMode'] == 'explicit_mask' or request['explicitMask'] is not None:
            specification(request['explicitMask'], mask=True)
        nd = request['outputNoData']
        require(nd == 'preserve_or_explicit' or isinstance(nd, dict), 'NODATA_AMBIGUOUS', 'Use preserve_or_explicit or an explicit value object')
        if isinstance(nd, dict):
            fields(nd, 'value', 'outputNoData')
            require(finite(nd['value']), 'NODATA_AMBIGUOUS', 'Explicit NoData must be finite')
        specs = request['inputs'] + ([request['explicitMask']] if request['explicitMask'] is not None else [])
    else:
        fields(request, 'tool input mask mapping unmapped output outputType outputNoData', 'reclass request')
        specification(request['input'])
        specification(request['mask'], mask=True)
        require(request['unmapped'] == 'NoData', 'SCHEMA_INVALID', 'Unmapped values must be NoData')
        require(isinstance(request['mapping'], list) and 1 <= len(request['mapping']) <= 128, 'RESOURCE_LIMIT', 'Provide 1..128 mapping ranges')
        ordered = []
        for rule in request['mapping']:
            fields(rule, 'when minInclusive maxExclusive class', 'mapping')
            require(rule['when'] == 'true', 'SCHEMA_INVALID', 'Only true mask pixels may be classified')
            require(finite(rule['minInclusive']) and finite(rule['maxExclusive']) and rule['minInclusive'] < rule['maxExclusive'], 'SCHEMA_INVALID', 'Ranges must be finite and increasing')
            require(type(rule['class']) is int, 'SCHEMA_INVALID', 'Class codes must be integers')
            ordered.append((rule['minInclusive'], rule['maxExclusive']))
        ordered.sort()
        require(all(a[1] <= b[0] for a, b in zip(ordered, ordered[1:])), 'SCHEMA_INVALID', 'Half-open mapping ranges must not overlap')
        require(type(request['outputNoData']) is int, 'NODATA_AMBIGUOUS', 'Integer NoData required')
        specs, expr = [request['input'], request['mask']], None
    require(isinstance(request['outputType'], str) and request['outputType'] in TYPES and (algebra or not request['outputType'].startswith('Float')), 'SCHEMA_INVALID', 'Unsupported output datatype')
    return algebra, specs, expr


class Budget:
    """Wall-clock, cancellation and storage checks shared by every block and publication."""
    def __init__(self, job):
        self.job, self.started = job, time.monotonic()
        for key, ceiling in CEILINGS.items():
            require(type(job['limits'].get(key)) is int and 0 < job['limits'][key] <= ceiling, 'RESOURCE_LIMIT', 'Invalid host budget: ' + key)
        require(job['limits']['memoryBytes'] >= 268435456, 'RESOURCE_LIMIT', 'Memory budget must be at least 256 MiB')

    def check(self):
        require(not self.job.get('_cancelled', [False])[0] and not (Path(self.job['tempRoot']) / 'cancelled').exists(), 'CANCELLED', 'Operation cancelled before publication')
        require((time.monotonic() - self.started) * 1000 < self.job['limits']['timeoutMs'], 'TIMEOUT', 'Operation exceeded its deadline')

    def storage(self, *directories):
        self.check()
        total = sum(p.stat().st_size for folder in directories for p in Path(folder).rglob('*') if p.is_file())
        require(total <= self.job['limits']['maxTempBytes'], 'RESOURCE_LIMIT', 'Temporary storage budget exceeded')


def windows(width, height, size):
    for y in range(0, height, size):
        for x in range(0, width, size):
            yield x, y, min(size, width - x), min(size, height - y)


def read_block(dataset, spec, window):
    import numpy as np
    band = dataset.GetRasterBand(spec['band'])
    a = band.ReadAsArray(*window)
    mask = band.GetMaskBand().ReadAsArray(*window)
    shape = (window[3], window[2])
    require(a is not None and mask is not None and a.shape == mask.shape == shape, 'BACKEND_ERROR', 'Raster block read returned an unexpected shape')
    a = np.asarray(a, dtype=np.float64)
    known = (mask != 0) & np.isfinite(a)
    nd = band.GetNoDataValue()
    if nd is not None:
        known &= ~np.isnan(a) if math.isnan(nd) else a != nd
    if 'missingValues' in spec:
        known &= ~np.isin(a, spec['missingValues'])
    return a, known


def tri_state(values, valid, spec):
    import numpy as np
    true = valid & np.isin(values, spec['trueValues'])
    false = valid & np.isin(values, spec['falseValues'])
    unknown = ~valid | np.isin(values, spec['unknownValues'])
    require(np.all(true | false | unknown), 'MASK_ENCODING_INVALID', 'Observed mask value has no declared state')
    return true, false, unknown


def output_nodata(request, descriptors, dtype):
    import numpy as np
    value = request['outputNoData']
    if request['tool'] == 'raster.algebra':
        if value == 'preserve_or_explicit':
            sentinels = [desc['bands'][s['band'] - 1]['noData'] for desc, s in zip(descriptors, request['inputs'])]
            require(sentinels[0] is not None and all(v == sentinels[0] for v in sentinels), 'NODATA_AMBIGUOUS', 'Sources disagree or lack NoData; provide an explicit sentinel')
            value = float('nan') if sentinels[0] == 'NaN' else sentinels[0]
        else:
            value = value['value']
    if dtype.kind in 'iu':
        bounds = np.iinfo(dtype)
        require(finite(value) and int(value) == value and bounds.min <= value <= bounds.max, 'NODATA_AMBIGUOUS', 'NoData must fit the integer datatype')
    else:
        require(type(value) in (int, float) and (math.isnan(value) or math.isfinite(value) and abs(value) <= np.finfo(dtype).max and float(np.asarray(value, dtype=dtype)) == value), 'NODATA_AMBIGUOUS', 'NoData must be exactly representable by the output datatype')
    return float(value) if dtype.kind == 'f' else int(value)


def encode(values, known, dtype, nodata):
    import numpy as np
    require(values.shape == known.shape, 'OUTPUT_QC_FAILED', 'Value and validity block shapes differ')
    valid_values = values[known]
    require(np.all(np.isfinite(valid_values)), 'OUTPUT_QC_FAILED', 'Nonfinite value marked valid')
    bounds = np.iinfo(dtype) if dtype.kind in 'iu' else np.finfo(dtype)
    require(np.all((valid_values >= bounds.min) & (valid_values <= bounds.max)), 'OUTPUT_RANGE', 'Valid result exceeds output datatype range')
    if dtype.kind in 'iu':
        require(np.all(valid_values == np.trunc(valid_values)), 'OUTPUT_RANGE', 'Fractional result cannot be stored in an integer datatype')
    result = np.full(values.shape, nodata, dtype=dtype)
    result[known] = valid_values.astype(dtype)
    require(not np.any(result[known] == nodata), 'NODATA_AMBIGUOUS', 'A valid result collides with the output NoData sentinel')
    return result


def operate(job, runtime):
    """Publish exactly one verified image and manifest, or remove owned unpublished staging."""
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    budget = Budget(job)
    budget.check()
    algebra, specs, expr = validate(job['request'])
    q, limits = job['request'], job['limits']
    try:
        return _operate(job,budget,algebra,specs,expr,runtime,gdal,np)
    except (runtime.Refusal, Refusal) as error:
        mapping = {'CHANGED': 'INPUT_CHANGED', 'PATH': 'PATH_DENIED', 'OUTSIDE_WORKSPACE': 'PATH_DENIED', 'INPUT_SIZE': 'RESOURCE_LIMIT', 'OUTPUT_SIZE': 'RESOURCE_LIMIT'}
        raise Refusal(mapping.get(error.code, error.code), str(error)) from error


def _operate(job,budget,algebra,specs,expr,runtime,gdal,np):
    q, limits = job['request'], job['limits']
    output = q['output']
    runtime.authorized(job['root'], output, job['trustedRoots'])
    for spec in specs:
        runtime.authorized(job['root'], spec['path'], job['trustedRoots'])
        require(spec['path'] != output and not spec['path'].startswith(output + '/'), 'PATH_DENIED', 'Input and output paths must be distinct')
    dtype = np.dtype(TYPES[q['outputType']][0])
    with ExitStack() as stack, tempfile.TemporaryDirectory(prefix='algebra-', dir=job['tempRoot']) as scratch:
        private = Path(scratch)
        parent_value, _, leaf = output.rpartition('/')
        parent_path = os.path.join(job['root'], parent_value) if parent_value else job['root']
        parent = runtime.open_dir(parent_path, stack)
        parent_id = os.fstat(parent)
        try:
            os.stat(leaf, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Refusal('OUTPUT_EXISTS', 'Output already exists; choose a new directory')
        # Admission precedes any peer snapshot copy, including the inspector's temporary copy.
        source_bytes = 0
        root_fd = runtime.open_dir(job['root'], stack)
        for spec in specs:
            _, st = runtime.open_source(root_fd, spec['path'], stack)
            require(st.st_nlink == 1, 'PATH_DENIED', 'Hard-linked inputs are not supported')
            require(0 < st.st_size <= limits['maxFileBytes'], 'RESOURCE_LIMIT', 'Input exceeds file budget')
            source_bytes += st.st_size
        require(source_bytes * 2 + 1048576 <= limits['maxTempBytes'], 'RESOURCE_LIMIT', 'Input snapshots exceed temporary budget')
        descriptors, datasets, verifiers = [], [], []
        for i, spec in enumerate(specs):
            budget.check()
            folder = private / str(i)
            folder.mkdir(mode=0o700)
            desc, path, verify = runtime.snapshot(job, spec['path'], folder, stack)
            require(desc['driver'] == 'GTiff', 'SCHEMA_INVALID', 'Only GeoTIFF is supported')
            ds = runtime.open_raster(path, desc)
            require(ds is not None, 'BACKEND_ERROR', 'Cannot reopen input snapshot')
            stack.callback(ds.Close)
            require(1 <= spec['band'] <= desc['bandCount'], 'BAND_INVALID', 'Requested band does not exist')
            require(desc['crsWkt'] and desc['transform'], 'CRS_UNKNOWN', 'Declared CRS and affine transform are required')
            t = desc['transform']
            require(t[2] == t[4] == 0 and t[1] > 0 and t[5] < 0 and not ds.GetGCPCount() and not ds.GetMetadata('RPC') and not ds.GetMetadata('GEOLOCATION'), 'GRID_MISMATCH', 'Provide north-up affine inputs without alternative georeferencing')
            require(desc['width'] * desc['height'] * desc['bandCount'] <= limits['maxCells'], 'RESOURCE_LIMIT', 'Input cell budget exceeded')
            meta = desc['bands'][spec['band'] - 1]
            require(meta['dataType'] in TYPES and meta['noData'] not in ('Infinity', '-Infinity'), 'SCHEMA_INVALID', 'Unsupported input scalar datatype or NoData')
            require(meta['scale'] in (None, 1) and meta['offset'] in (None, 0), 'SCHEMA_INVALID', 'Apply scale/offset explicitly before algebra')
            band = ds.GetRasterBand(spec['band'])
            require(band.GetColorTable() is None and band.GetColorInterpretation() in (gdal.GCI_Undefined, gdal.GCI_GrayIndex), 'SCHEMA_INVALID', 'Only unpaletted scalar bands are supported')
            block = band.GetBlockSize()
            require(block[0] * block[1] * 8 <= limits['memoryBytes'] // 8, 'RESOURCE_LIMIT', 'Input decode block exceeds memory budget')
            if descriptors:
                require(runtime.same_grid(descriptors[0], desc, 0), 'GRID_MISMATCH', 'CRS, shape or exact affine grid differs; align input grids before calculation')
            descriptors.append(desc)
            datasets.append(ds)
            verifiers.append(verify)
            budget.storage(private)
        sources = job.get('decodedSources', [])
        observed = {desc['path']: desc['files'][0]['sha256'] for desc in descriptors}
        require(all(source['artifact_kind'] == 'geotiff' and observed.get(source['path']) == source['sha256']
                    for source in sources), 'DECODED_SOURCE_CHANGED', 'Decoded GeoTIFF differs from its supplied SHA-256')
        data_count = len(q['inputs']) if algebra else 1
        units = [desc['bands'][s['band'] - 1]['unit'] for desc, s in zip(descriptors[:data_count], specs[:data_count])]
        require(all(v == units[0] for v in units), 'SCHEMA_INVALID', 'Input units differ; no automatic unit conversion is performed')
        ref = descriptors[0]
        width, height = ref['width'], ref['height']
        require(width * height * len(specs) <= limits['maxCells'], 'RESOURCE_LIMIT', 'Aggregate input cell budget exceeded')
        nd = output_nodata(q, descriptors, dtype)
        if not algebra:
            bounds = np.iinfo(dtype)
            require(all(bounds.min <= r['class'] <= bounds.max and r['class'] != nd for r in q['mapping']), 'OUTPUT_RANGE', 'Class codes must fit datatype and differ from NoData')
        size = q['blockSize'] if algebra else 128
        # Each node may retain value+known arrays; reserve overhead for masks, GDAL and libraries.
        memory = size * size * ((expr.summary['nodes'] if expr else 8) * 24 + len(specs) * 24 + 128)
        require(memory <= limits['memoryBytes'] // 4, 'RESOURCE_LIMIT', 'Requested block/AST exceeds working-memory budget')
        tiles = ((width + 127) // 128) * ((height + 127) // 128)
        encoded_bound = tiles * (128 * 128 * dtype.itemsize + 16) + 1048576
        require(encoded_bound <= limits['maxFileBytes'] and source_bytes + encoded_bound * 2 + 1048576 <= limits['maxTempBytes'], 'RESOURCE_LIMIT', 'Output admission exceeds file or temporary budget')
        staged = Path(tempfile.mkdtemp(prefix='.raster-algebra-', dir=f'/proc/self/fd/{parent}'))
        published = False
        try:
            image = staged / 'image.tif'
            out = gdal.GetDriverByName('GTiff').Create(str(image), width, height, 1, TYPES[q['outputType']][1], options=['TILED=YES', 'BLOCKXSIZE=128', 'BLOCKYSIZE=128', 'COMPRESS=NONE', 'BIGTIFF=IF_SAFER'])
            require(out is not None, 'BACKEND_ERROR', 'Cannot create staged image')
            qc = {'pixels': width * height, 'valid': 0, 'nodata': 0, 'inputInvalid': 0, 'arithmeticInvalid': 0, 'maskTrue': 0, 'maskFalse': 0, 'maskUnknown': 0, 'unmapped': 0, 'blocks': 0, 'classes': {str(r['class']): 0 for r in q.get('mapping', [])}}
            expected_pixels = hashlib.sha256()
            try:
                out.SetGeoTransform(ref['transform'])
                out.SetProjection(ref['crsWkt'])
                band = out.GetRasterBand(1)
                band.SetNoDataValue(nd)
                for window in windows(width, height, size):
                    budget.check()
                    arrays, known = zip(*(read_block(ds, s, window) for ds, s in zip(datasets, specs)))
                    all_valid = np.logical_and.reduce(known[:data_count])
                    qc['inputInvalid'] += int((~all_valid).sum())
                    # In per-input mode the expression consumes each band's validity independently.
                    independent = algebra and q['maskMode'] == 'per_input_validity'
                    if not algebra or q['explicitMask'] is not None:
                        mask_spec = q['explicitMask'] if algebra else q['mask']
                        true, false, unknown = tri_state(arrays[-1], known[-1], mask_spec)
                        qc['maskTrue'] += int(true.sum())
                        qc['maskFalse'] += int(false.sum())
                        qc['maskUnknown'] += int(unknown.sum())
                        active = true if independent else all_valid & true
                    else:
                        active = np.ones_like(all_valid) if independent else all_valid
                    if algebra:
                        values, valid, faults = expr.run(dict(zip([s['id'] for s in q['inputs']], arrays)), dict(zip([s['id'] for s in q['inputs']], known)), active)
                        qc['arithmeticInvalid'] += int(faults.sum())
                    else:
                        values = np.zeros(active.shape, dtype=np.float64)
                        valid = np.zeros(active.shape, dtype=bool)
                        for rule in q['mapping']:
                            hit = active & (arrays[0] >= rule['minInclusive']) & (arrays[0] < rule['maxExclusive'])
                            values[hit] = rule['class']
                            valid |= hit
                            qc['classes'][str(rule['class'])] += int(hit.sum())
                        qc['unmapped'] += int((active & ~valid).sum())
                    result = encode(values, valid, dtype, nd)
                    qc['valid'] += int(valid.sum())
                    qc['nodata'] += int((~valid).sum())
                    qc['blocks'] += 1
                    expected_pixels.update(result.tobytes(order='C'))
                    band.WriteArray(result, window[0], window[1])
                    budget.storage(private, staged)
                out.FlushCache()
            finally:
                out.Close()
            require(image.stat().st_size <= limits['maxFileBytes'], 'RESOURCE_LIMIT', 'Encoded image exceeds file budget')
            budget.check()
            delivered = runtime.describe(image, limits, None, None, None)
            meta = delivered['bands'][0]
            nd_json = 'NaN' if isinstance(nd, float) and math.isnan(nd) else nd
            require(runtime.same_grid(ref, delivered, 0) and delivered['bandCount'] == 1 and meta['dataType'] == q['outputType'] and meta['noData'] == nd_json, 'OUTPUT_QC_FAILED', 'Readback grid, datatype or NoData differs')
            readback = runtime.open_raster(image, delivered)
            require(readback is not None, 'OUTPUT_QC_FAILED', 'Cannot reopen output')
            counts = {'valid': 0, 'nodata': 0, 'classes': {k: 0 for k in qc['classes']}}
            actual_pixels = hashlib.sha256()
            try:
                rb = readback.GetRasterBand(1)
                require(rb.GetMaskFlags() == gdal.GMF_NODATA, 'OUTPUT_QC_FAILED', 'Readback must expose declared NoData mask')
                for window in windows(width, height, size):
                    budget.check()
                    raw = rb.ReadAsArray(*window)
                    require(raw is not None and raw.shape == (window[3], window[2]) and raw.dtype == dtype, 'OUTPUT_QC_FAILED', 'Readback shape or datatype differs')
                    actual_pixels.update(raw.tobytes(order='C'))
                    valid = np.isfinite(raw) & (True if nd_json == 'NaN' else raw != nd)
                    mask = rb.GetMaskBand().ReadAsArray(*window)
                    require(mask is not None and np.array_equal(mask != 0, valid), 'OUTPUT_QC_FAILED', 'Readback validity differs')
                    require(np.all(np.isfinite(raw) | (~valid & np.isnan(raw) & (nd_json == 'NaN'))), 'OUTPUT_QC_FAILED', 'Unexpected nonfinite output')
                    counts['valid'] += int(valid.sum())
                    counts['nodata'] += int((~valid).sum())
                    for code in counts['classes']:
                        counts['classes'][code] += int((valid & (raw == int(code))).sum())
            finally:
                readback.Close()
            require(actual_pixels.hexdigest() == expected_pixels.hexdigest() and counts['valid'] == qc['valid'] and counts['nodata'] == qc['nodata'] and counts['classes'] == qc['classes'] and qc['valid'] + qc['nodata'] == qc['pixels'], 'OUTPUT_QC_FAILED', 'Readback pixels or counts differ')
            budget.check()
            for verify in verifiers:
                verify()
                budget.check()
            with image.open('rb') as stream:
                sha = hashlib.file_digest(stream, 'sha256').hexdigest()
            inputs = [{'path': s['path'], 'band': s['band'], 'id': s.get('id'), 'sha256': desc['files'][0]['sha256'], 'dtype': desc['bands'][s['band'] - 1]['dataType'], 'noData': desc['bands'][s['band'] - 1]['noData'], 'maskFlags': ds.GetRasterBand(s['band']).GetMaskFlags(), 'grid': {'width': desc['width'], 'height': desc['height'], 'crs': desc['crsWkt'], 'transform': desc['transform']}} for s, desc, ds in zip(specs, descriptors, datasets)]
            receipt = {'success': True, 'tool': q['tool'], 'plugin': 'gis-raster-algebra', 'executionId': str(uuid.uuid4()), 'parameters': q, 'ast': expr.summary if expr else None, 'inputs': inputs,
                       'output': {'path': output + '/image.tif', 'sha256': sha, 'sizeBytes': image.stat().st_size, 'dtype': q['outputType'], 'noData': nd_json, 'maskFlags': gdal.GMF_NODATA, 'grid': {'width': width, 'height': height, 'crs': delivered['crsWkt'], 'transform': delivered['transform']}},
                       'qc': {**qc, 'readbackVerified': True, 'inputHashesVerified': True, 'pixelSha256': actual_pixels.hexdigest()}, 'manifest': output + '/manifest.json', 'limitations': ['SCIENCE_UNVERIFIED', 'CONTENT_REGISTRATION_UNVERIFIED', 'NO_UNIT_CONVERSION', 'NORTH_UP_SCALAR_GEOTIFF_ONLY', 'FALSE_AND_UNKNOWN_MASK_EXCLUDED'], 'backend': {'gdal': gdal.VersionInfo('RELEASE_NAME'), 'numpy': np.__version__, 'network': 'disabled'}, 'context': job.get('context', {})}
            if sources:
                receipt['decodedSources'] = sources
            text = json.dumps(receipt, allow_nan=False, separators=(',', ':')) + '\n'
            require(len(text.encode()) <= 524288, 'RESOURCE_LIMIT', 'Manifest exceeds metadata budget')
            with (staged / 'manifest.json').open('x') as stream:
                stream.write(text)
            budget.storage(private, staged)
            with ExitStack() as check:
                current = runtime.open_dir(parent_path, check)
                require(runtime.identity(os.fstat(current))[:2] == runtime.identity(parent_id)[:2], 'INPUT_CHANGED', 'Output parent changed')
            for path in staged.iterdir():
                os.chmod(path, 0o600)
                with path.open('rb') as stream:
                    os.fsync(stream.fileno())
            stage_fd = os.open(staged, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(stage_fd)
            finally:
                os.close(stage_fd)
            budget.check()
            runtime.no_replace(parent, staged.name, leaf)
            published = True
            try:
                os.fsync(parent)
                # Rename preserves the checked inode; verify the delivered file through the held parent.
                fd = os.open(leaf + '/image.tif', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
                with os.fdopen(fd, 'rb') as stream:
                    require(hashlib.file_digest(stream, 'sha256').hexdigest() == sha, 'PUBLICATION_UNKNOWN', 'Published output hash changed; inspect manifest before reuse')
            except (OSError, Refusal) as error:
                raise Refusal('PUBLICATION_UNKNOWN', 'Publication completed but durable readback is uncertain; inspect manifest before retry') from error
            return receipt
        finally:
            if not published:
                shutil.rmtree(staged)


def main(job_path,runtime):
    try:
        job = json.loads(Path(job_path).read_text())
        budget = Budget(job)
        memory = job['limits']['memoryBytes']
        # Cold GDAL native loading can stall below this address-space floor.
        # Reject before applying RLIMIT_AS; never silently raise the host budget.
        require(memory >= 1073741824, 'RESOURCE_LIMIT', 'Cold GDAL worker requires at least 1 GiB memoryBytes')
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = memory
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        file_limit = min(job['limits']['maxFileBytes'], job['limits']['maxTempBytes'])
        resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit, file_limit))
        job['_cancelled'] = [False]
        def stop(signum, frame):
            job['_cancelled'][0] = True
            raise Refusal('CANCELLED' if signum == signal.SIGTERM else 'TIMEOUT', 'Worker interrupted; inspect manifest if publication already completed')
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGALRM, stop)
        signal.setitimer(signal.ITIMER_REAL, job['limits']['timeoutMs'] / 1000)
        for key, value in {'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable', 'GDAL_CONFIG_FILE': '/dev/null', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'PROJ_NETWORK': 'OFF', 'OPENBLAS_NUM_THREADS': '1', 'OMP_NUM_THREADS': '1'}.items():
            os.environ[key] = value
        runtime.deny_network()
        result = operate(job,runtime)
    except (runtime.Refusal, Refusal) as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except OSError as error:
        result = {'success': False, 'code': {errno.ENOENT: 'NOT_FOUND', errno.EACCES: 'PATH_DENIED', errno.EPERM: 'PATH_DENIED', errno.ELOOP: 'PATH_DENIED', errno.ENOTDIR: 'PATH_DENIED', errno.EFBIG: 'RESOURCE_LIMIT'}.get(error.errno, 'BACKEND_ERROR'), 'message': 'A required resource could not be safely accessed'}
    except Exception as error:
        result = {'success': False, 'code': 'BACKEND_ERROR', 'message': 'Raster operation failed: ' + type(error).__name__}
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))
