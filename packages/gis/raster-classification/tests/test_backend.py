"""Known truth GeoTIFFs, independent union/find oracle, filesystem and worker failures."""
from collections import Counter
import copy
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import pytest
from osgeo import gdal, osr

gdal.UseExceptions()
spec=importlib.util.spec_from_file_location('classification_backend',Path(__file__).parents[1]/'src/backend.py')
b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)


def raster(root,values,width=None,nodata=-9999,mask=None,epsg=4326,transform=(0,1,0,10,0,-1),dtype=gdal.GDT_Float64, options=()):
    width=width or len(values);height=len(values)//width
    gdal.SetConfigOption('GDAL_TIFF_INTERNAL_MASK','YES');gdal.SetConfigOption('GDAL_PAM_ENABLED','NO')
    ds=gdal.GetDriverByName('GTiff').Create(str(root/'input.tif'),width,height,1,dtype,options=list(options))
    if transform:ds.SetGeoTransform(transform)
    if epsg:
        ref=osr.SpatialReference();ref.ImportFromEPSG(epsg);ds.SetProjection(ref.ExportToWkt())
    band=ds.GetRasterBand(1)
    if nodata is not None:band.SetNoDataValue(nodata)
    band.WriteRaster(0,0,width,height,struct.pack('<'+'d'*len(values),*values),buf_type=gdal.GDT_Float64)
    if mask:
        ds.CreateMaskBand(gdal.GMF_PER_DATASET);band.GetMaskBand().WriteRaster(0,0,width,height,bytes(mask))
    ds.Close()


def job_for(root,mode='INTERVAL_CLASSIFY',connectivity=None):
    return {'root':str(root),'trustedRoots':[str(root)],'tempRoot':str(root),'context':{'sessionId':'test-session','callId':'test-call'},'limits':{'maxFileBytes':16777216,'maxCells':100000,'maxRegions':10000,'maxTempBytes':67108864,'memoryBytes':1073741824,'timeoutMs':30000},'request':{'input':'input.tif','output':'out.tif','band':1,'mode':mode,'breaks':[-2,0,2,4] if mode=='INTERVAL_CLASSIFY' else [],'classes':[1,7,65535] if mode=='INTERVAL_CLASSIFY' else [],'connectivity':connectivity,'minimumRegionPixels':1,'intervalRule':'LEFT_CLOSED_RIGHT_OPEN_LAST_CLOSED','outOfRange':'NODATA','nodataPolicy':'PRESERVE_AS_NODATA'}}


@pytest.fixture
def job(tmp_path):
    raster(tmp_path,[-3,-2,-1,0,1,2,3,4,5,-9999,float('nan'),float('inf'),-float('inf')])
    return job_for(tmp_path)


def read(path):
    ds=gdal.Open(str(path));raw=ds.GetRasterBand(1).ReadRaster(buf_type=gdal.GDT_UInt16);result=struct.unpack('<'+'H'*(ds.RasterXSize*ds.RasterYSize),raw);ds.Close();return result


def refuses(job,code):
    with pytest.raises(b.Refusal) as e:b.operate(job)
    assert e.value.code==code
    assert not (Path(job['root'])/job['request']['output']).exists()
    assert not list(Path(job['tempRoot']).glob('classification-*'))


def union_oracle(values,width,connectivity):
    """Independent union/find over prior neighbors; compare partitions, never label numbers."""
    parent=list(range(len(values)))
    def find(x):
        while parent[x]!=x:
            parent[x]=parent[parent[x]];x=parent[x]
        return x
    for i,v in enumerate(values):
        if v==0:continue
        row,col=divmod(i,width)
        neighbors=[]
        if col:neighbors.append(i-1)
        if row:neighbors.append(i-width)
        if connectivity==8 and row:
            if col:neighbors.append(i-width-1)
            if col+1<width:neighbors.append(i-width+1)
        for j in neighbors:
            if values[j]==v:parent[find(i)]=find(j)
    groups={}
    for i,v in enumerate(values):
        if v:groups.setdefault(find(i),set()).add(i)
    return {frozenset(g) for g in groups.values()}


def partitions(values):
    groups={}
    for i,v in enumerate(values):
        if v:groups.setdefault(v,set()).add(i)
    return {frozenset(g) for g in groups.values()}


def test_endpoint_truth_hash_qc_readback(job):
    root=Path(job['root']);before=(root/'input.tif').read_bytes();result=b.operate(job)
    assert read(root/'out.tif')==(0,1,1,7,7,65535,65535,65535,0,0,0,0,0)
    assert result['qc']['classCounts']==[{'code':1,'pixels':2},{'code':7,'pixels':2},{'code':65535,'pixels':3}]
    assert result['qc']['totalPixels']==13 and result['qc']['validPixels']==7
    assert result['qc']['sourceInvalidPixels']==1 and result['qc']['nonfinitePixels']==3 and result['qc']['outOfRangePixels']==2
    assert result['source']['sha256']==hashlib.sha256(before).hexdigest()
    assert result['output']['sha256']==hashlib.sha256((root/'out.tif').read_bytes()).hexdigest()
    assert before==(root/'input.tif').read_bytes()
    assert result['scienceStatus']=='EXPLORATORY_ONLY' and result['algorithm']['name']=='GDAL raster reclassify'
    ds=gdal.Open(str(root/'out.tif'));assert ds.GetRasterBand(1).GetNoDataValue()==0;assert ds.GetGeoTransform()==(0,1,0,10,0,-1);ds.Close()


@pytest.mark.parametrize('connectivity',[4,8])
@pytest.mark.parametrize('values,width', [([1,0,0,1],2),([1,2,1,2,1,2,3,3,3],3),([0,0,0,0],2),([5],1),([1,1,2,2,1,2],3)])
def test_regions_independent_partition_oracle(tmp_path,connectivity,values,width):
    raster(tmp_path,values,width,nodata=0)
    job=job_for(tmp_path,'CONNECTED_REGIONS',connectivity);result=b.operate(job)
    actual=read(tmp_path/'out.tif');expected=union_oracle(values,width,connectivity)
    assert partitions(actual)==expected
    assert result['qc']['componentCount']==len(expected)
    assert sum(g['pixels'] for g in result['qc']['regions'])==sum(v!=0 for v in values)
    assert Counter({c['code']:c['pixels'] for c in result['qc']['classCounts']})==Counter(v for v in values if v)
    assert result['status']==('EMPTY' if not expected else 'COMPLETED')


def test_mask_nodata_nonfinite_and_byte(tmp_path):
    raster(tmp_path,[0,1,2,-9999,float('nan'),float('inf')],mask=[0,255,255,255,255,255])
    job=job_for(tmp_path);job['request']['classes']=[1,2,3];r=b.operate(job)
    assert read(tmp_path/'out.tif')==(0,2,3,0,0,0)
    assert r['qc']['sourceInvalidPixels']==2 and r['qc']['nonfinitePixels']==2
    assert r['output']['dtype']=='Byte'


@pytest.mark.parametrize('nodata',[0,float('nan'),float('inf'),None])
def test_nodata_encodings_and_empty(tmp_path,nodata):
    values=[nodata]*2 if nodata is not None else [float('nan')]*2
    raster(tmp_path,values,nodata=nodata);r=b.operate(job_for(tmp_path))
    assert r['status']=='EMPTY' and read(tmp_path/'out.tif')==(0,0)
    assert r['qc']['nodataPixels']==2


@pytest.mark.parametrize('key,value,code',[
    ('breaks',[0,0,2],'BREAKS_INVALID'),('breaks',[2,1,0],'BREAKS_INVALID'),('breaks',[0,float('inf')],'BREAKS_INVALID'),('breaks',[0,float('nan')],'BREAKS_INVALID'),('classes',[1,1,2],'CLASS_CODE_INVALID'),('classes',[0,1,2],'CLASS_CODE_INVALID'),('classes',[1,2,65536],'CLASS_CODE_INVALID'),('classes',[1,2],'CLASS_CODE_INVALID'),('classes',[1,2,3.5],'CLASS_CODE_INVALID'),('minimumRegionPixels',2,'MERGE_UNSUPPORTED'),('band',2,'BAND_INVALID'),('band',True,'BAND_INVALID'),('mode','ALGBRA','SCHEMA_INVALID'),('connectivity',4,'SCHEMA_INVALID'),('intervalRule','guess','SCHEMA_INVALID')])
def test_strict_rules(job,key,value,code):
    job['request'][key]=value;refuses(job,code)


@pytest.mark.parametrize('key,value,code',[('maxCells',2,'RESOURCE_LIMIT'),('maxFileBytes',2,'RESOURCE_LIMIT'),('maxTempBytes',2,'RESOURCE_LIMIT'),('memoryBytes',100,'RESOURCE_LIMIT')])
def test_budgets(job,key,value,code):
    job['limits'][key]=value;refuses(job,code)


@pytest.mark.parametrize('name',['../input.tif','/tmp/input.tif','https://example.com/a.tif','a/../input.tif','a//b.tif','a\\b.tif','input.dat'])
def test_input_paths(job,name):
    job['request']['input']=name
    with pytest.raises(b.Refusal):b.operate(job)
    assert not (Path(job['root'])/'out.tif').exists()


@pytest.mark.parametrize('kind',['symlink','parent-symlink','outside','same','overwrite','hardlink','external-mask','pam'])
def test_filesystem(job,kind):
    root=Path(job['root'])
    if kind=='symlink':(root/'link.tif').symlink_to(root/'input.tif');job['request']['input']='link.tif'
    if kind=='parent-symlink':(root/'link').symlink_to(root,target_is_directory=True);job['request']['output']='link/out.tif'
    if kind=='outside':job['trustedRoots']=[str(root/'other')]
    if kind=='same':job['request']['output']='input.tif'
    if kind=='overwrite':(root/'out.tif').write_bytes(b'KEEP')
    if kind=='hardlink':os.link(root/'input.tif',root/'hard.tif')
    if kind=='external-mask':(root/'input.tif.msk').write_bytes(b'not silent')
    if kind=='pam':(root/'input.tif.aux.xml').write_text('<PAMDataset/>')
    with pytest.raises(b.Refusal):b.operate(job)
    if kind=='overwrite':assert (root/'out.tif').read_bytes()==b'KEEP'
    assert not list(root.glob('classification-*'))


@pytest.mark.parametrize('kind',['crs','transform','rotation','scaled'])
def test_grid_and_scale(tmp_path,kind):
    raster(tmp_path,[1],epsg=None if kind=='crs' else 4326,transform=None if kind=='transform' else (0,1,.2,1,0,-1) if kind=='rotation' else (0,1,0,1,0,-1))
    if kind=='scaled':
        ds=gdal.Open(str(tmp_path/'input.tif'),gdal.GA_Update);ds.GetRasterBand(1).SetScale(2);ds.Close()
    with pytest.raises(b.Refusal):b.operate(job_for(tmp_path))


def test_region_code_and_component_budgets(tmp_path):
    raster(tmp_path,[1,2,1,2]);j=job_for(tmp_path,'CONNECTED_REGIONS',4);j['limits']['maxRegions']=2
    refuses(j,'RESOURCE_LIMIT')
    raster(tmp_path,[1,1.5]);j['limits']['maxRegions']=100;refuses(j,'CLASS_CODE_INVALID')


def test_input_changed_and_readback_failure(job,monkeypatch):
    root=Path(job['root']);original=b.readback
    def mutate(*args):
        value=original(*args)
        with (root/'input.tif').open('ab') as stream:stream.write(b'changed')
        return value
    monkeypatch.setattr(b,'readback',mutate);refuses(job,'INPUT_CHANGED')
    monkeypatch.setattr(b,'readback',lambda *a: (_ for _ in ()).throw(b.Refusal('OUTPUT_QC_FAILED','injected')))
    refuses(job,'OUTPUT_QC_FAILED')


def test_cancel_before_publish_and_collision(job,monkeypatch):
    root=Path(job['root']);original=b.readback
    def cancel(*args):
        value=original(*args);(root/'cancelled').write_text('yes');return value
    monkeypatch.setattr(b,'readback',cancel);refuses(job,'CANCELLED')
    (root/'cancelled').unlink();monkeypatch.setattr(b,'readback',original)
    publish=b.no_replace
    def collision(old,staged,parent,leaf):
        fd=os.open(leaf,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600,dir_fd=parent);os.write(fd,b'KEEP');os.close(fd)
        publish(old,staged,parent,leaf)
    monkeypatch.setattr(b,'no_replace',collision)
    with pytest.raises(b.Refusal) as e:b.operate(job)
    assert e.value.code=='OUTPUT_EXISTS' and (root/'out.tif').read_bytes()==b'KEEP'
    assert not list(root.glob('classification-*'))


def test_actual_cli_seccomp_and_json(job):
    root=Path(job['root']);path=root/'job.json';path.write_text(json.dumps(job))
    run=subprocess.run([sys.executable,'-I','-B',str(Path(b.__file__)),'--job',str(path)],capture_output=True,text=True,timeout=30,env={'PATH':os.environ['PATH'],'OPENBLAS_NUM_THREADS':'1','OMP_NUM_THREADS':'1','GDAL_DRIVER_PATH':'disable','GDAL_PYTHON_DRIVER_PATH':'disable'})
    assert run.returncode==0,run.stderr
    r=json.loads(run.stdout);assert r['success'],(r,run.stderr)
    assert r['qc']['validPixels']==7 and r['algorithm']['version']=='3.11.5'


def test_float32_six_classes_and_final_threshold(tmp_path):
    import numpy as np
    below = np.nextafter(np.float32(.25), np.float32(0))
    above = np.nextafter(np.float32(.25), np.float32(1))
    raster(tmp_path, [-1, -.25, -.1, -.05, 0, .1, below, .25, above, 1, 2], dtype=gdal.GDT_Float32)
    job = job_for(tmp_path)
    job['request'].update(breaks=[-1, -.25, -.1, 0, .1, .25, 1], classes=[1, 2, 3, 4, 5, 6])
    b.operate(job)
    # Stored Float32 -0.1 is just below the exact decimal threshold.
    assert read(tmp_path/'out.tif') == (1, 2, 2, 3, 4, 5, 5, 6, 6, 6, 0)


@pytest.mark.parametrize('key,value', [
    ('maxIntervalCells', 1 << 53), ('maxIntervalCells', 0), ('maxIntervalCells', None),
    ('maxIntervalCells', True), ('maxIntervalCells', 1.5), ('maxCells', 262145),
    ('maxRegions', 10001), ('maxFileBytes', 268435457), ('maxTempBytes', 536870913),
])
def test_hard_budgets(job, key, value):
    job['limits'][key] = value
    refuses(job, 'RESOURCE_LIMIT')


def test_mode_limits_and_legacy_default(tmp_path):
    cells = 513 * 512
    raster(tmp_path, [1] * cells, width=513, dtype=gdal.GDT_Float32)
    job = job_for(tmp_path)
    job['limits'].update(maxCells=262144, memoryBytes=2147483648)
    refuses(job, 'RESOURCE_LIMIT')
    job['limits']['maxIntervalCells'] = cells - 1
    refuses(job, 'RESOURCE_LIMIT')
    job['limits']['maxIntervalCells'] = cells
    regions = job_for(tmp_path, 'CONNECTED_REGIONS', 4)
    regions['limits'] = dict(job['limits'])
    refuses(regions, 'RESOURCE_LIMIT')
    assert b.operate(job)['qc']['validPixels'] == cells


@pytest.mark.parametrize('code,bytes_per_code', [(7, 1), (256, 2)])
def test_interval_disk_reservation(tmp_path, code, bytes_per_code):
    cells = 256 * 256
    raster(tmp_path, [1] * cells, width=256, dtype=gdal.GDT_Float32, options=['COMPRESS=DEFLATE'])
    job = job_for(tmp_path)
    job['request']['classes'] = [1, code, 3]
    budget = (tmp_path/'input.tif').stat().st_size + cells * bytes_per_code + 8 + b.MIB
    job['limits']['maxTempBytes'] = budget - 1
    refuses(job, 'RESOURCE_LIMIT')
    job['limits']['maxTempBytes'] = budget
    assert b.operate(job)['qc']['validPixels'] == cells


@pytest.mark.parametrize('space', [0, b.MIB + 600])
def test_insufficient_free_space(job, monkeypatch, space):
    usage = b.shutil.disk_usage(job['tempRoot'])
    monkeypatch.setattr(b.shutil, 'disk_usage', lambda path: usage._replace(free=space))
    if space:
        job['request']['classes'] = [1, 2, 3]
        raster(Path(job['root']), [1] * 200, width=20, nodata=None, dtype=gdal.GDT_Byte)
    refuses(job, 'RESOURCE_LIMIT')


def test_interval_rejects_oversized_native_decode_block(job):
    job['limits']['memoryBytes'] = 512 * b.MIB
    with pytest.raises(b.Refusal, match='Interval window'):
        b.admit_interval(job['limits'], None, 1000, 4_000_000, 1, 1, 120 * b.MIB)


def test_receipt_limit_prevents_publication(tmp_path):
    raster(tmp_path, list(range(1, 10001)), width=100, nodata=0, dtype=gdal.GDT_UInt16)
    job = job_for(tmp_path, 'CONNECTED_REGIONS', 4)
    with pytest.raises(b.Refusal, match='Receipt exceeds'):
        b.operate(job)
    assert sorted(p.name for p in tmp_path.iterdir()) == ['input.tif']


def test_interval_streams_large_tiled_raster(tmp_path, monkeypatch):
    import numpy as np

    width, height = 4097, 2049
    source = tmp_path / 'input.tif'
    ref = osr.SpatialReference()
    ref.ImportFromEPSG(4326)
    with gdal.GetDriverByName('GTiff').Create(str(source), width, height, 1, gdal.GDT_Float32,
                                           options=['TILED=YES', 'COMPRESS=DEFLATE']) as ds:
        ds.SetGeoTransform((0, 1, 0, height, 0, -1))
        ds.SetSpatialRef(ref)
        band = ds.GetRasterBand(1)
        row = (np.arange(width, dtype=np.float32) % 9) - 3
        for y in range(0, height, 64):
            band.WriteArray(np.broadcast_to(row, (min(64, height - y), width)), 0, y)

    original_read = gdal.Band.ReadAsArray
    max_area = 0

    def read_window(band, x, y, cols, rows):
        nonlocal max_area
        max_area = max(max_area, cols * rows)
        assert cols <= 256 and rows <= 256
        return original_read(band, x, y, cols, rows)

    monkeypatch.setattr(gdal.Band, 'ReadAsArray', read_window)
    job = job_for(tmp_path)
    job['limits'].update(maxIntervalCells=width * height, maxFileBytes=32 << 20)
    receipt = b.operate(job)
    expected = np.select([(row >= -2) & (row < 0), (row >= 0) & (row < 2), (row >= 2) & (row <= 4)],
                         [1, 7, 65535], default=0)
    assert receipt['qc']['validPixels'] == int(np.count_nonzero(expected)) * height
    assert max_area == 256 ** 2
    with gdal.Open(str(tmp_path / 'out.tif')) as ds:
        band = ds.GetRasterBand(1)
        assert band.GetBlockSize() == [256, 256]
        for x, y in ((254, 255), (4093, 2048)):
            np.testing.assert_array_equal(band.ReadAsArray(x, y, 4, 1)[0], expected[x:x + 4])
    assert sorted(p.name for p in tmp_path.iterdir()) == ['input.tif', 'out.tif']
