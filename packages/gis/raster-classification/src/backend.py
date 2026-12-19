"""Bounded GeoTIFF classification and GDAL polygonize/rasterize regional labels."""
from __future__ import annotations
import argparse
from collections import Counter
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
import signal
import shutil
import tempfile
import time
import uuid


def adjacent(name):
    spec = importlib.util.spec_from_file_location('classification_' + name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


p = adjacent('paths')
Refusal, require = p.Refusal, p.require
CEILINGS = {'maxFileBytes': 268435456, 'maxCells': 262144, 'maxIntervalCells': 8000000, 'maxRegions': 10000,
            'maxTempBytes': 536870912, 'memoryBytes': 2147483648, 'timeoutMs': 180000}
MIB = 1 << 20
CACHE_BYTES = 16 * MIB
FIELDS = {'input', 'output', 'band', 'mode', 'breaks', 'classes', 'connectivity',
          'minimumRegionPixels', 'intervalRule', 'outOfRange', 'nodataPolicy'}


def validate(request, limits):
    require(set(request) == FIELDS, 'SCHEMA_INVALID', 'Supply exactly the declared classification fields')
    limits = {'maxIntervalCells': limits.get('maxCells'), **limits}
    for key, ceiling in CEILINGS.items():
        require(type(limits.get(key)) is int and 0 < limits[key] <= ceiling, 'RESOURCE_LIMIT', 'Invalid host budget ' + key)
    require(limits['memoryBytes'] >= 536870912, 'RESOURCE_LIMIT', 'At least 512 MiB address space is required')
    require(type(request['band']) is int and request['band'] > 0, 'BAND_INVALID', 'Band must be a positive integer')
    require(request['nodataPolicy'] == 'PRESERVE_AS_NODATA', 'SCHEMA_INVALID', 'Choose PRESERVE_AS_NODATA')
    require(request['intervalRule'] == 'LEFT_CLOSED_RIGHT_OPEN_LAST_CLOSED' and request['outOfRange'] == 'NODATA', 'SCHEMA_INVALID', 'Choose the fixed interval and out-of-range policies')
    require(type(request['minimumRegionPixels']) is int and request['minimumRegionPixels'] == 1, 'MERGE_UNSUPPORTED', 'Only label output is supported; minimumRegionPixels must be 1')
    breaks, classes = request['breaks'], request['classes']
    require(type(breaks) is list and type(classes) is list, 'SCHEMA_INVALID', 'breaks and classes must be arrays')
    if request['mode'] == 'INTERVAL_CLASSIFY':
        require(2 <= len(breaks) <= 257 and all(type(x) in (int, float) and math.isfinite(x) for x in breaks) and all(a < b for a, b in zip(breaks, breaks[1:])), 'BREAKS_INVALID', 'Provide 2–257 finite strictly increasing boundaries')
        require(len(classes) == len(breaks) - 1 and all(type(x) is int and 1 <= x <= 65535 for x in classes) and len(set(classes)) == len(classes), 'CLASS_CODE_INVALID', 'Provide one unique positive UInt16 code per bounded interval')
        require(request['connectivity'] is None, 'SCHEMA_INVALID', 'Interval mode requires null connectivity')
    else:
        require(request['mode'] == 'CONNECTED_REGIONS' and not breaks and not classes and type(request['connectivity']) is int and request['connectivity'] in (4, 8), 'SCHEMA_INVALID', 'Region mode requires empty rules and connectivity 4 or 8')
    return limits


def authorized(job, value):
    p.relative(value)
    require(Path(value).suffix.lower() in ('.tif', '.tiff'), 'PATH_DENIED', 'Only local GeoTIFF paths are supported')
    root = job['root']
    require(isinstance(root, str) and os.path.isabs(root) and os.path.normpath(root) == root, 'PATH_DENIED', 'Session cwd must be canonical and absolute')
    absolute = os.path.join(root, value)
    require(any(isinstance(t, str) and os.path.isabs(t) and os.path.normpath(t) == t and os.path.commonpath([absolute, t]) == t for t in job['trustedRoots']), 'PATH_DENIED', 'Path is outside the host-authorized roots')
    return absolute


def check_cancel(job):
    require(not job.get('_cancelled', [False])[0] and not (Path(job['tempRoot']) / 'cancelled').exists(), 'CANCELLED', 'Operation cancelled; inspect the destination receipt before retrying')
    require(time.monotonic() <= job['_deadline'], 'RESOURCE_LIMIT', 'Classification deadline exceeded')


def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def snapshot(job, folder, stack):
    """Read through held no-follow FDs; recheck pathname identity and bytes before publication."""
    name = job['request']['input']
    authorized(job, name)
    root = p.open_dir(job['root'], stack)
    for suffix in ('.msk', '.aux.xml', '.ovr'):
        with ExitStack() as sidecars:
            try:
                p.open_source(root, name + suffix, sidecars)
            except FileNotFoundError:
                continue
            raise Refusal('PATH_DENIED', 'External raster sidecars require ingestion; only internal masks are supported')
    source, before = p.open_source(root, name, stack)
    require(before.st_nlink == 1, 'PATH_DENIED', 'Hard-linked sources require ingestion')
    require(0 < before.st_size <= job['limits']['maxFileBytes'], 'RESOURCE_LIMIT', 'Encoded input exceeds the byte budget')
    require(before.st_size * 2 + MIB <= job['limits']['maxTempBytes']
            and before.st_size + MIB <= shutil.disk_usage(folder).free, 'RESOURCE_LIMIT', 'Input snapshot exceeds temporary storage budget')
    target = folder / 'input.tif'
    with target.open('xb') as dest:
        os.chmod(target, 0o600)
        digest = p.digest(source, dest, before.st_size)
    require(p.identity(before) == p.identity(os.fstat(source)), 'INPUT_CHANGED', 'Input changed while taking its snapshot')
    def verify():
        with ExitStack() as checking:
            current_root = p.open_dir(job['root'], checking)
            current, now = p.open_source(current_root, name, checking)
            require(p.identity(os.fstat(root))[:2] == p.identity(os.fstat(current_root))[:2] and p.identity(before) == p.identity(now) == p.identity(os.fstat(source)), 'INPUT_CHANGED', 'Input identity changed')
            require(p.digest(current, limit=before.st_size) == digest == p.digest(source, limit=before.st_size), 'INPUT_CHANGED', 'Input bytes changed')
            require(p.identity(now) == p.identity(os.fstat(current)), 'INPUT_CHANGED', 'Input changed during verification')
            for suffix in ('.msk', '.aux.xml', '.ovr'):
                try:
                    p.open_source(current_root, name + suffix, checking)
                except FileNotFoundError:
                    continue
                raise Refusal('INPUT_CHANGED', 'A source sidecar appeared during execution')
    return target, digest, before.st_size, verify


def encode_nodata(value):
    if value is None or math.isfinite(value):
        return value
    return 'NaN' if math.isnan(value) else 'Infinity' if value > 0 else '-Infinity'


def create(path, width, height, dtype, transform, crs):
    from osgeo import gdal
    ds = gdal.GetDriverByName('GTiff').Create(str(path), width, height, 1, dtype, options=['COMPRESS=NONE', 'BIGTIFF=NO'])
    os.chmod(path, 0o600)
    ds.SetGeoTransform(transform); ds.SetProjection(crs)
    ds.GetRasterBand(1).SetNoDataValue(0); ds.GetRasterBand(1).Fill(0)
    return ds


def window_rows(width):
    return max(1, min(64, MIB // (width * 32)))


def admit_interval(limits, private, parent, source_bytes, width, height, sample_bytes, block_bytes):
    """Reserve a full row even when it exceeds the usual window, plus the largest decode block."""
    cells = width * height
    # Float64 source and conversion, masks, codes, audit and unique/sort work arrays.
    buffers = width * window_rows(width) * 64
    require(128 * MIB + CACHE_BYTES + block_bytes + buffers <= limits['memoryBytes'] // 2,
            'RESOURCE_LIMIT', 'Interval window or decode block exceeds memory budget')
    # Uncompressed Float64 finite.tif, mapped and classified codes, and staged output.
    # Reserve a MiB for GeoTIFF headers and strip tables, then check actual sizes before publication.
    output = cells * sample_bytes
    intermediates = cells * 8 + 2 * output + MIB
    require(output <= limits['maxFileBytes'] and source_bytes + intermediates + output <= limits['maxTempBytes'],
            'RESOURCE_LIMIT', 'Interval files exceed encoded output or temporary storage budget')
    same_disk = private.stat().st_dev == os.fstat(parent).st_dev
    require(shutil.disk_usage(private).free >= intermediates + (output if same_disk else 0)
            and (same_disk or shutil.disk_usage(parent).free >= output + MIB),
            'RESOURCE_LIMIT', 'Insufficient space for interval files')


def classify_rows(job, src, prepared):
    """GDAL Reclassify owns threshold mapping; windows normalize invalid cells and audit counts."""
    import numpy as np
    from osgeo import gdal
    request = job['request']; band = src.GetRasterBand(request['band'])
    width, height = src.RasterXSize, src.RasterYSize
    counts = Counter(); invalid = nonfinite = outside = 0
    rows = window_rows(width)
    nodata = band.GetNoDataValue()
    cleaned = gdal.GetDriverByName('GTiff').Create(str(Path(job['_private'])/'finite.tif'), width, height, 1, gdal.GDT_Float64)
    cleaned.SetGeoTransform(src.GetGeoTransform()); cleaned.SetProjection(src.GetProjectionRef())
    def window(y,n):
        values = band.ReadAsArray(0,y,width,n)
        mask = band.GetMaskBand().ReadAsArray(0,y,width,n) != 0
        if nodata is not None:
            mask &= ~np.isnan(values) if math.isnan(nodata) else values != nodata
        # Compare the same Float64 values as GDAL at decimal breaks adjacent to Float32 values.
        return values.astype(np.float64, copy=False), mask, np.isfinite(values)
    try:
        for y in range(0,height,rows):
            check_cancel(job)
            n = min(rows,height-y)
            values, mask, finite = window(y,n)
            invalid += int(np.count_nonzero(~mask)); nonfinite += int(np.count_nonzero(mask & ~finite))
            cleaned.GetRasterBand(1).WriteArray(np.where(mask & finite, values, 0),0,y)
        cleaned.FlushCache()
        mapped = None
        if request['mode'] == 'INTERVAL_CLASSIFY':
            # No model-supplied mapping text reaches GDAL. Invalid cells are normalized
            # independently because GDAL 3.11 NaN interval parsing is ambiguous.
            mapping = ';'.join('['+repr(float(a))+','+repr(float(b))+(']' if i==len(request['classes'])-1 else ')')+'='+str(code) for i,(a,b,code) in enumerate(zip(request['breaks'],request['breaks'][1:],request['classes'])))+';DEFAULT=0'
            def progress(complete,message,data):
                check_cancel(job)
                return 1
            with gdal.Run('raster','reclassify',input=cleaned,output=str(Path(job['_private'])/'mapped.tif'),output_format='GTiff',creation_option=['COMPRESS=NONE','TILED=NO'],mapping=mapping,output_data_type=gdal.GetDataTypeName(prepared.GetRasterBand(1).DataType),progress=progress) as algorithm:
                mapped = algorithm.Output()
                for y in range(0,height,rows):
                    check_cancel(job); n=min(rows,height-y)
                    values,mask,finite=window(y,n); good=mask & finite
                    result=mapped.GetRasterBand(1).ReadAsArray(0,y,width,n)
                    result[~good]=0
                    in_domain=(values>=request['breaks'][0]) & (values<=request['breaks'][-1])
                    outside+=int(np.count_nonzero(good & ~in_domain))
                    # Independently check the generated native mappings, including all endpoints.
                    expected=np.zeros((n,width),dtype=np.uint16)
                    for i,code in enumerate(request['classes']):
                        expected[good & (values>=request['breaks'][i]) & ((values<=request['breaks'][i+1]) if i==len(request['classes'])-1 else (values<request['breaks'][i+1]))]=code
                    require(bool(np.array_equal(result,expected)),'OUTPUT_QC_FAILED','GDAL interval mapping disagrees with the frozen endpoint rules')
                    codes,numbers=np.unique(result[result!=0],return_counts=True)
                    counts.update({str(int(k)):int(v) for k,v in zip(codes,numbers)})
                    prepared.GetRasterBand(1).WriteArray(result,0,y)
        else:
            for y in range(0,height,rows):
                check_cancel(job); n=min(rows,height-y)
                values,mask,finite=window(y,n); good=mask & finite
                require(bool(np.all((values[good]>=1) & (values[good]<=65535) & (values[good]==np.floor(values[good])))),'CLASS_CODE_INVALID','Region input valid cells must be positive integral UInt16 codes')
                result=np.where(good,values,0).astype(np.uint16)
                codes,numbers=np.unique(result[result!=0],return_counts=True)
                counts.update({str(int(k)):int(v) for k,v in zip(codes,numbers)})
                prepared.GetRasterBand(1).WriteArray(result,0,y)
        prepared.FlushCache()
        return dict(sorted(counts.items(),key=lambda x:int(x[0]))),invalid,nonfinite,outside
    finally:
        cleaned.Close()


def regions(job, prepared, output):
    """GDAL owns connected-component discovery and pixel-center rasterization."""
    from osgeo import gdal, ogr, osr
    reference = osr.SpatialReference(); reference.ImportFromWkt(prepared.GetProjectionRef())
    vector = ogr.GetDriverByName('Memory').CreateDataSource('regions')
    layer = vector.CreateLayer('regions', srs=reference, geom_type=ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn('class', ogr.OFTInteger))
    layer.CreateField(ogr.FieldDefn('label', ogr.OFTInteger))
    options = ['8CONNECTED=8'] if job['request']['connectivity'] == 8 else []
    def progress(complete, message, data):
        check_cancel(job)
        require(layer.GetFeatureCount() <= job['limits']['maxRegions'], 'RESOURCE_LIMIT', 'Region count exceeds host budget')
        return 1
    try:
        require(gdal.Polygonize(prepared.GetRasterBand(1), prepared.GetRasterBand(1).GetMaskBand(), layer, 0, options, callback=progress) == 0, 'BACKEND_ERROR', 'GDAL Polygonize failed')
        count = layer.GetFeatureCount()
        require(count <= job['limits']['maxRegions'], 'RESOURCE_LIMIT', 'Region count exceeds host budget')
        groups = []
        layer.ResetReading()
        for index, feature in enumerate(layer, 1):
            check_cancel(job)
            feature.SetField('label', index); layer.SetFeature(feature)
            groups.append({'id': index, 'classCode': feature.GetField('class')})
        layer.ResetReading()
        if count:
            require(gdal.RasterizeLayer(output, [1], layer, options=['ATTRIBUTE=label'], callback=progress) == 0, 'BACKEND_ERROR', 'GDAL Rasterize failed')
        output.FlushCache()
        return groups
    finally:
        vector = None


def readback(job, source, prepared, path, expected_counts, groups):
    import numpy as np
    from osgeo import gdal, osr
    result = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[path.name], open_options=['GEOREF_SOURCES=INTERNAL'])
    require(result is not None, 'OUTPUT_QC_FAILED', 'Output could not be reopened')
    try:
        a, b = osr.SpatialReference(), osr.SpatialReference()
        a.ImportFromWkt(source.GetProjectionRef()); b.ImportFromWkt(result.GetProjectionRef())
        require(result.RasterXSize == source.RasterXSize and result.RasterYSize == source.RasterYSize and result.GetGeoTransform() == source.GetGeoTransform() and a.IsSame(b), 'OUTPUT_QC_FAILED', 'Output grid or CRS changed')
        band = result.GetRasterBand(1)
        require(result.RasterCount == 1 and band.GetNoDataValue() == 0 and band.DataType == prepared.GetRasterBand(1).DataType, 'OUTPUT_QC_FAILED', 'Output encoding differs from admitted encoding')
        counts = Counter(); region_counts = Counter()
        mapping = np.zeros(len(groups)+1, dtype=np.uint16)
        for group in groups:
            mapping[group['id']] = group['classCode']
        for y in range(result.RasterYSize):
            check_cancel(job)
            expected = prepared.GetRasterBand(1).ReadAsArray(0, y, result.RasterXSize, 1)
            actual = band.ReadAsArray(0, y, result.RasterXSize, 1)
            require(bool(np.all((band.GetMaskBand().ReadAsArray(0,y,result.RasterXSize,1)!=0) == (expected!=0))), 'OUTPUT_QC_FAILED', 'Output validity mask changed')
            if job['request']['mode'] == 'CONNECTED_REGIONS':
                require(int(actual.max()) <= len(groups), 'OUTPUT_QC_FAILED', 'Unknown region ID in output')
                require(bool(np.array_equal(mapping[actual], expected)), 'OUTPUT_QC_FAILED', 'Region output does not preserve class membership')
                ids, numbers = np.unique(actual[actual!=0], return_counts=True)
                region_counts.update({str(int(i)):int(n) for i,n in zip(ids,numbers)})
                actual = mapping[actual]
            else:
                require(bool(np.array_equal(actual, expected)), 'OUTPUT_QC_FAILED', 'Output pixels differ from classified windows')
            codes, numbers = np.unique(actual[actual!=0], return_counts=True)
            counts.update({str(int(i)):int(n) for i,n in zip(codes,numbers)})
        require(dict(counts) == expected_counts and len(region_counts) == len(groups), 'OUTPUT_QC_FAILED', 'Readback count conservation failed')
        for group in groups:
            group['pixels'] = region_counts[str(group['id'])]
        return groups
    finally:
        result.Close()


def no_replace(oldfd, staged, parent, leaf):
    lib = ctypes.CDLL(None, use_errno=True)
    require(hasattr(lib, 'renameat2'), 'PATH_DENIED', 'Linux atomic no-replace publication is required')
    rename = lib.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(oldfd, os.fsencode(staged), parent, os.fsencode(leaf), 1):
        error = ctypes.get_errno()
        if error == errno.EEXIST:
            raise Refusal('OUTPUT_EXISTS', 'Output already exists')
        raise OSError(error, 'No-replace publication failed')


def operate(job):
    from osgeo import gdal, osr
    gdal.UseExceptions(); osr.UseExceptions()
    started = time.time(); job['_deadline'] = time.monotonic() + job['limits']['timeoutMs']/1000
    request, limits = job['request'], job['limits']
    limits = validate(request, limits)
    check_cancel(job)
    authorized(job, request['input']); authorized(job, request['output'])
    require(request['input'] != request['output'], 'PATH_DENIED', 'Input and output must differ')
    # Output is a GeoTIFF file. Its complete receipt is returned by the native tool.
    for key, value in {'GDAL_DRIVER_PATH':'disable','GDAL_PYTHON_DRIVER_PATH':'disable','GDAL_PAM_ENABLED':'NO','GDAL_DISABLE_READDIR_ON_OPEN':'EMPTY_DIR','PROJ_NETWORK':'OFF','GDAL_TIFF_INTERNAL_MASK':'YES'}.items():
        gdal.SetConfigOption(key,value)
    cache_bytes = CACHE_BYTES
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    with ExitStack() as stack, tempfile.TemporaryDirectory(prefix='classification-', dir=job['tempRoot']) as private_name:
        private = Path(private_name); job['_private'] = private_name
        image, digest, source_bytes, verify = snapshot(job, private, stack)
        source = gdal.OpenEx(str(image), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=['input.tif'], open_options=['GEOREF_SOURCES=INTERNAL'])
        require(source is not None, 'BACKEND_ERROR', 'Cannot open GeoTIFF snapshot'); stack.callback(source.Close)
        width, height = source.RasterXSize, source.RasterYSize
        cells = width * height
        interval = request['mode'] == 'INTERVAL_CLASSIFY'
        cell_limit = limits['maxIntervalCells'] if interval else limits['maxCells']
        require(0 < cells <= cell_limit, 'RESOURCE_LIMIT', 'Raster exceeds cell budget for ' + request['mode'])
        if not interval:
            require(cells * 2048 + 128 * MIB <= limits['memoryBytes'] // 2, 'RESOURCE_LIMIT', 'Raster exceeds polygon memory budget')
            require(source_bytes + cells * 40 + MIB <= limits['maxTempBytes'], 'RESOURCE_LIMIT', 'Raster exceeds temporary storage budget')
        require(request['band'] <= source.RasterCount, 'BAND_INVALID', 'Requested band does not exist')
        gt, crs = source.GetGeoTransform(can_return_null=True), source.GetProjectionRef()
        require(gt and crs and all(math.isfinite(v) for v in gt) and gt[1]>0 and gt[5]<0 and gt[2]==gt[4]==0, 'CRS_UNKNOWN', 'A declared north-up affine grid and CRS are required')
        reference = osr.SpatialReference(); reference.ImportFromWkt(crs)
        require(reference.Validate()==0 and not source.GetGCPCount() and not source.GetMetadata('RPC') and not source.GetMetadata('GEOLOCATION'), 'CRS_UNKNOWN', 'Unsupported or invalid georeference')
        band = source.GetRasterBand(request['band'])
        require(band.DataType in (gdal.GDT_Byte,gdal.GDT_UInt16,gdal.GDT_Int16,gdal.GDT_UInt32,gdal.GDT_Int32,gdal.GDT_Float32,gdal.GDT_Float64) and band.GetColorTable() is None and band.GetColorInterpretation() in (gdal.GCI_Undefined,gdal.GCI_GrayIndex), 'CLASS_CODE_INVALID', 'Only unpaletted real scalar bands are supported')
        block = band.GetBlockSize()
        block_bytes = block[0] * block[1] * 8
        require(block_bytes <= limits['memoryBytes']//8, 'RESOURCE_LIMIT', 'Raster decode block exceeds memory budget')
        require(band.GetScale() in (None,1) and band.GetOffset() in (None,0), 'SCHEMA_INVALID', 'Scaled or offset rasters require explicit ingestion; thresholds apply to stored values')
        dtype = gdal.GDT_UInt16 if request['mode']=='CONNECTED_REGIONS' or max(request['classes'])>255 else gdal.GDT_Byte
        parent_text, _, leaf = request['output'].rpartition('/')
        parent_path = os.path.join(job['root'], parent_text) if parent_text else job['root']
        parent = p.open_dir(parent_path, stack); parent_identity = os.fstat(parent)
        try:
            os.stat(leaf,dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Refusal('OUTPUT_EXISTS','Output already exists')
        if interval:
            admit_interval(limits, private, parent, source_bytes, width, height, gdal.GetDataTypeSize(dtype) // 8, block_bytes)
        prepared = create(private/'classified.tif',width,height,dtype,gt,crs); stack.callback(prepared.Close)
        counts, invalid, nonfinite, outside = classify_rows(job,source,prepared)
        stage_path = Path(tempfile.mkdtemp(prefix='.classification-', dir=f'/proc/self/fd/{parent}'))
        stage_fd = os.open(str(stage_path), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, stage_fd)
        stack.callback(shutil.rmtree, stage_path, ignore_errors=True)
        output_path = stage_path/'result.tif'
        groups = []
        if request['mode']=='CONNECTED_REGIONS':
            output = create(output_path,width,height,dtype,gt,crs)
            try:
                groups = regions(job,prepared,output)
            finally:
                output.Close()
        else:
            prepared.FlushCache()
            # GDAL CreateCopy retains the admitted grid and explicit output NoData.
            output = gdal.GetDriverByName('GTiff').CreateCopy(str(output_path), prepared, options=['COMPRESS=NONE','BIGTIFF=NO'])
            output.Close(); os.chmod(output_path,0o600)
        groups = readback(job,source,prepared,output_path,counts,groups)
        valid = sum(counts.values())
        require(valid+invalid+nonfinite+outside == width*height, 'OUTPUT_QC_FAILED','Pixel conservation failed')
        output_bytes = output_path.stat().st_size
        private_bytes = sum(f.stat().st_size for f in private.iterdir() if f.is_file())
        require(output_bytes <= limits['maxFileBytes'] and output_bytes + private_bytes <= limits['maxTempBytes'],
                'RESOURCE_LIMIT', 'Encoded output or temporary storage exceeds budget')
        verify(); check_cancel(job)
        qc = {'inputStable':True,'gridPreserved':True,'readbackPassed':True,'totalPixels':width*height,'validPixels':valid,'sourceInvalidPixels':invalid,'nonfinitePixels':nonfinite,'outOfRangePixels':outside,'nodataPixels':invalid+nonfinite+outside,'classCounts':[{'code':int(k),'pixels':v} for k,v in counts.items()],'componentCount':len(groups),'regions':groups}
        receipt = {'success':True,'tool':'raster.classify_regions','plugin':'gis-raster-classification','pluginVersion':'1.0.0','executionId':str(uuid.uuid4()),'mode':request['mode'],'status':'EMPTY' if not valid else 'COMPLETED','source':{'path':request['input'],'sha256':digest,'bytes':source_bytes,'band':request['band'],'crs':crs,'transform':list(gt),'width':width,'height':height,'nodata':encode_nodata(band.GetNoDataValue()),'dtype':gdal.GetDataTypeName(band.DataType),'maskFlags':band.GetMaskFlags()},'parameters':dict(request),'output':{'path':request['output'],'sha256':sha(output_path),'bytes':output_path.stat().st_size,'dtype':gdal.GetDataTypeName(dtype),'nodata':0,'width':width,'height':height,'crs':crs,'transform':list(gt)},'qc':qc,'algorithm':{'name':'GDAL Polygonize + Rasterize' if request['mode']=='CONNECTED_REGIONS' else 'GDAL raster reclassify','version':gdal.VersionInfo('RELEASE_NAME'),'connectivity':request['connectivity']},'scienceStatus':'EXPLORATORY_ONLY','limitations':['NO_SCIENTIFIC_CERTIFICATION','NO_SMALL_REGION_MERGE','NORTH_UP_GEOTIFF_ONLY','NODATA_NORMALIZED_TO_ZERO','EXTERNAL_SIDECARS_UNSUPPORTED','REGION_IDS_HAVE_NO_SEMANTIC_MEANING'],'context':job.get('context',{'sessionId':'unknown','callId':'unknown'}),'startedAt':started,'completedAt':time.time()}
        require(len(json.dumps(receipt,allow_nan=False).encode()) <= 524288,'RESOURCE_LIMIT','Receipt exceeds protocol budget; reduce region budget')
        with ExitStack() as checking:
            current = p.open_dir(parent_path,checking)
            require(p.identity(os.fstat(current))[:2] == p.identity(parent_identity)[:2], 'INPUT_CHANGED','Output parent changed')
        with output_path.open('rb') as stream: os.fsync(stream.fileno())
        check_cancel(job)
        no_replace(stage_fd,'result.tif',parent,leaf)
        os.fsync(parent)
        return receipt


def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--job',required=True); args=parser.parse_args()
    try:
        job=json.loads(Path(args.job).read_text()); validate(job['request'],job['limits'])
        cancelled=[False]; job['_cancelled']=cancelled
        def interrupted(signum,frame):
            cancelled[0]=True
            raise Refusal('CANCELLED','Worker interrupted; inspect output before retrying')
        signal.signal(signal.SIGTERM,interrupted)
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = job['limits']['memoryBytes']
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        resource.setrlimit(resource.RLIMIT_FSIZE,(job['limits']['maxTempBytes'],job['limits']['maxTempBytes']))
        adjacent('runtime').deny_network()
        result=operate(job)
    except Refusal as error:
        result={'success':False,'code':error.code,'message':str(error)}
    except ImportError as error:
        result={'success':False,'code':'BACKEND_UNAVAILABLE','message':'GDAL and NumPy bindings are required'}
    except OSError as error:
        result={'success':False,'code':{errno.ENOENT:'NOT_FOUND',errno.EACCES:'PERMISSION',errno.EPERM:'PERMISSION',errno.ELOOP:'SYMLINK',errno.ENOTDIR:'NOT_FILE',errno.EFBIG:'RESOURCE_LIMIT'}.get(error.errno,'BACKEND_ERROR'),'message':'Classification could not safely access a required file; inspect output before retrying'}
    except Exception as error:
        result={'success':False,'code':'BACKEND_ERROR','message':'Classification failed: '+type(error).__name__+'; inspect output before retrying'}
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__=='__main__':
    main()
