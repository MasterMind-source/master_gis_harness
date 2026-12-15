"""Independent analytic grid oracles and real GDAL/file-system refusal cases."""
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
spec = importlib.util.spec_from_file_location('grid_backend', Path(__file__).parents[1] / 'src/backend.py')
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
runtime_spec = importlib.util.spec_from_file_location('raster_runtime', Path(__file__).parents[2] / 'raster-runtime' / 'runtime.py')
runtime = importlib.util.module_from_spec(runtime_spec); sys.modules[runtime_spec.name] = runtime; runtime_spec.loader.exec_module(runtime)
b.Refusal = runtime.Refusal
b.d = runtime
b.same_grid = runtime.same_grid
b.count_valid = runtime.count_valid
b.no_replace = runtime.no_replace

def operate(job):
    return b.operate(job, runtime)


def raster(root, name, width=8, height=8, gt=(0, 1, 0, 8, 0, -1), epsg=4326, nodata=-9999, values=None, bands=1, driver='GTiff'):
    gdal.SetConfigOption('GDAL_DISABLE_READDIR_ON_OPEN', None)
    ds = gdal.GetDriverByName(driver).Create(str(root / name), width, height, bands, gdal.GDT_Float32)
    if gt: ds.SetGeoTransform(gt)
    if epsg:
        crs = osr.SpatialReference(); crs.ImportFromEPSG(epsg); ds.SetProjection(crs.ExportToWkt())
    for i in range(1, bands + 1):
        band = ds.GetRasterBand(i)
        if nodata is not None: band.SetNoDataValue(nodata)
        band.SetScale(2); band.SetOffset(3); band.SetUnitType('m'); band.SetDescription('test scalar')
        data = values if values is not None else [float(x + y * 10) for y in range(height) for x in range(width)]
        band.WriteRaster(0, 0, width, height, struct.pack('<' + 'f' * len(data), *data))
    ds.Close()
    return root / name


@pytest.fixture
def job(tmp_path):
    raster(tmp_path, 'input.tif'); raster(tmp_path, 'reference.tif', 3, 3, (2, 1, 0, 6, 0, -1))
    return {'root': str(tmp_path), 'trustedRoots': [str(tmp_path)], 'tempRoot': str(tmp_path), 'context': {'sessionId': 'test', 'callId': 'test'}, 'request': {'tool': 'raster.warp_to_grid', 'input': 'input.tif', 'reference': 'reference.tif', 'output': 'out', 'resampling': 'nearest', 'dataKind': 'continuous', 'coverage': 'require-full'}, 'limits': {'maxFileBytes': 16777216, 'maxCells': 1000000, 'maxBands': 8, 'maxTempBytes': 67108864, 'memoryBytes': 1073741824, 'warpMemoryBytes': 16777216, 'gridTolerancePixels': 1e-9}}


def pair(job, mode='align'):
    q = job['request']; q['tool'] = 'raster.prepare_pair'; q['target'] = q.pop('input'); q.pop('coverage'); q['mode'] = mode


def pixels(path):
    ds = gdal.Open(str(path)); w, h = ds.RasterXSize, ds.RasterYSize
    raw = ds.ReadRaster(); ds.Close()
    return struct.unpack('<' + 'f' * (w*h), raw)


def refuses(job, code):
    root = Path(job['root'])
    with pytest.raises(b.Refusal) as error: operate(job)
    assert error.value.code == code
    assert not (root / 'out').exists()
    assert not list(root.glob('.raster-grid-*'))


def test_nearest_clip_receipt_and_independent_pixels(job):
    root = Path(job['root']); before = (root/'input.tif').read_bytes()
    value = operate(job)
    assert value['success'] and value['imageCreated']
    assert pixels(root / 'out/image.tif') == tuple(x + y*10 for y in range(2, 5) for x in range(2, 5))
    assert value['prepared']['transform'] == [2, 1, 0, 6, 0, -1]
    assert value['qc']['validPixelsPerBand'] == [9]
    assert value['files'][0]['sha256'] == hashlib.sha256((root/'out/image.tif').read_bytes()).hexdigest()
    assert value['target']['files'][0]['sha256'] == hashlib.sha256(before).hexdigest()
    assert (root/'input.tif').read_bytes() == before
    assert json.loads((root/'out/manifest.json').read_text()) == value
    assert value['prepared']['bands'][0]['scale'] == 2 and value['prepared']['bands'][0]['offset'] == 3


def test_bilinear_analytic_plane(job):
    root = Path(job['root']); raster(root, 'reference.tif', 3, 3, (2.25, 1, 0, 5.75, 0, -1))
    job['request']['resampling'] = 'bilinear'
    value = operate(job)
    # Pixel centers are shifted +.25 in source column and row: a linear plane is exact.
    assert pixels(root/'out/image.tif') == pytest.approx([x + .25 + (y + .25)*10 for y in range(2,5) for x in range(2,5)], abs=1e-6)
    assert value['qc']['coverageFraction'] == 1


def test_pair_legacy_check_align_and_no_copy(job):
    root = Path(job['root']); pair(job, 'check'); refuses(job, 'GRID_MISMATCH')
    job['request']['mode'] = 'align'; assert operate(job)['imageCreated']
    job['request']['output'] = 'equal'; job['request']['reference'] = 'input.tif'
    result = operate(job)
    assert not result['imageCreated'] and result['prepared'] is None and result['output']['image'] is None
    assert sorted(p.name for p in (root/'equal').iterdir()) == ['manifest.json', 'qc.json']


def test_partial_nodata_counts_and_explicit_policy(job):
    root = Path(job['root']); raster(root,'reference.tif',4,4,(-2,1,0,10,0,-1))
    refuses(job,'PARTIAL_COVERAGE_UNSUPPORTED')
    job['request']['coverage'] = 'allow-partial-nodata'; value = operate(job)
    assert value['qc']['coveredPixelCenters'] == 4 and value['qc']['validPixelsPerBand'] == [4]
    assert pixels(root/'out/image.tif') == (-9999,)*10 + (0,1) + (-9999,-9999,10,11)


def test_partial_requires_nodata_and_zero_stays_valid(job):
    root=Path(job['root']); raster(root,'input.tif',nodata=None)
    raster(root,'reference.tif',4,4,(-2,1,0,10,0,-1)); job['request']['coverage']='allow-partial-nodata'
    refuses(job,'NODATA_REQUIRED')
    raster(root,'reference.tif',2,2,(0,1,0,8,0,-1))
    assert operate(job)['qc']['validPixelsPerBand']==[4]
    assert pixels(root/'out/image.tif')[0]==0


def test_reprojection_independent_web_mercator_oracle(job):
    root = Path(job['root'])
    # Web Mercator equation independently determines the destination pixel centers.
    radius=6378137.0
    west=radius*math.radians(2); north=radius*math.log(math.tan(math.pi/4+math.radians(6)/2))
    raster(root,'reference.tif',3,3,(west,100000,0,north,0,-100000),3857)
    value=operate(job)
    expected=[]
    for y in range(3):
        lat=math.degrees(2*math.atan(math.exp((north-(y+.5)*100000)/radius))-math.pi/2)
        for x in range(3):
            lon=math.degrees((west+(x+.5)*100000)/radius)
            expected.append(math.floor(lon)+10*math.floor(8-lat))
    assert pixels(root/'out/image.tif')==tuple(expected)
    assert value['prepared']['transform']==value['reference']['transform']
    job['request']['output']='legacy'; pair(job)
    with pytest.raises(b.Refusal,match='same CRS'): operate(job)


@pytest.mark.parametrize('field,value,code', [('input','../input.tif','PATH'),('input','/vsimem/input.tif','PATH'),('reference','https://a.tif','PATH'),('output','../out','PATH'),('output','/tmp/out','PATH'),('resampling','cubic','RESAMPLING'),('dataKind','bad','RESAMPLING'),('coverage','guess','CONTRACT')])
def test_request_refusals(job,field,value,code):
    job['request'][field]=value; refuses(job,code)


def test_categorical_nearest_only(job):
    job['request']['dataKind']='categorical'; job['request']['resampling']='bilinear'; refuses(job,'RESAMPLING')
    job['request']['resampling']='nearest'; assert operate(job)['success']


@pytest.mark.parametrize('kind,code',[('crs','CRS_OR_GRID_UNKNOWN'),('transform','CRS_OR_GRID_UNKNOWN'),('rotation','UNSUPPORTED_GRID'),('mask','EXPLICIT_MASK_WARP_UNSUPPORTED'),('empty','NO_VALID_PIXELS'),('far','NO_OVERLAP')])
def test_unsupported_grids(job,kind,code):
    root=Path(job['root'])
    if kind=='crs': raster(root,'input.tif',epsg=None)
    if kind=='transform': raster(root,'input.tif',gt=None)
    if kind=='rotation': raster(root,'input.tif',gt=(0,1,.1,8,0,-1))
    if kind=='empty': raster(root,'input.tif',values=[-9999]*64)
    if kind=='far': raster(root,'input.tif',gt=(100,1,0,108,0,-1))
    if kind=='mask':
        ds=gdal.Open(str(root/'input.tif'),gdal.GA_Update); ds.CreateMaskBand(gdal.GMF_PER_DATASET); ds.GetRasterBand(1).GetMaskBand().Fill(255); ds.Close()
    refuses(job,code)


def test_noclobber_atomic_and_roots(job):
    root=Path(job['root']); (root/'out').mkdir(); (root/'out/keep').write_text('keep')
    with pytest.raises(b.Refusal) as error: operate(job)
    assert error.value.code=='OUTPUT_EXISTS' and (root/'out/keep').read_text()=='keep'
    (root/'out/keep').unlink(); (root/'out').rmdir()
    job['trustedRoots']=[str(root/'elsewhere')]; refuses(job,'OUTSIDE_WORKSPACE')
    job['trustedRoots']=[str(root)]; (root/'link.tif').symlink_to(root/'input.tif'); job['request']['input']='link.tif'; refuses(job,'SYMLINK')


@pytest.mark.parametrize('key,value,code',[('maxCells',4,'INPUT_SIZE'),('maxFileBytes',2,'INPUT_SIZE'),('maxTempBytes',100,'OUTPUT_SIZE'),('maxBands',0,'CONTRACT')])
def test_budgets(job,key,value,code):
    job['limits'][key]=value; refuses(job,code)


def test_grid_tolerance(job):
    root=Path(job['root']); pair(job,'check'); job['request']['reference']='input.tif'
    a=b.d.inspect({**job,'request':{'input':'input.tif'}}); other=dict(a);other['transform']=list(a['transform']);other['transform'][0]+=5e-10
    assert b.same_grid(a,other,1e-9) and not b.same_grid(a,other,0)
    other['transform'][0]+=1e-5; assert not b.same_grid(a,other,1e-9)


def test_source_change_before_publish(job,monkeypatch):
    root=Path(job['root']); original=runtime.count_valid
    def mutate(ds):
        result=original(ds)
        with (root/'input.tif').open('ab') as stream: stream.write(b'changed')
        return result
    monkeypatch.setattr(runtime,'count_valid',mutate); refuses(job,'CHANGED')


def test_publish_collision_race(job,monkeypatch):
    root=Path(job['root']); original=runtime.no_replace
    def collide(parent,staged,leaf):
        os.mkdir(leaf,dir_fd=parent)
        original(parent,staged,leaf)
    monkeypatch.setattr(runtime,'no_replace',collide)
    with pytest.raises(b.Refusal) as error: operate(job)
    assert error.value.code=='OUTPUT_EXISTS' and list((root/'out').iterdir())==[]
    assert not list(root.glob('.raster-grid-*'))


def test_envi_and_cli(job):
    root=Path(job['root']); raster(root,'input.dat',driver='ENVI'); (root/'input.dat.aux.xml').unlink(missing_ok=True); job['request']['input']='input.dat'
    p=root/'job.json';p.write_text(json.dumps(job))
    runtime_path=Path(runtime.__file__)
    run=subprocess.run([sys.executable,'-I','-B',str(runtime_path),'--backend',str(Path(b.__file__)),'--job',str(p)],capture_output=True,text=True,timeout=30,env={**os.environ,'OPENBLAS_NUM_THREADS':'1','OMP_NUM_THREADS':'1','GDAL_DRIVER_PATH':'disable','GDAL_PYTHON_DRIVER_PATH':'disable'})
    assert run.returncode==0,run.stderr
    value=json.loads(run.stdout); assert value['success'],value
    assert value['target']['driver']=='ENVI' and len(value['target']['files'])==2
    assert pixels(root/'out/image.tif')==tuple(x+y*10 for y in range(2,5) for x in range(2,5))


def test_external_mask_refused_and_hardlink(job):
    root=Path(job['root']); (root/'input.tif.msk').write_bytes(b'mask')
    refuses(job,'EXPLICIT_MASK_WARP_UNSUPPORTED')
    (root/'input.tif.msk').unlink(); os.link(root/'input.tif',root/'hardlink.tif')
    refuses(job,'UNSUPPORTED_LAYOUT')


def test_nodata_zero_nan_multiband_and_output_failure(job,monkeypatch):
    root=Path(job['root']); raster(root,'input.tif',nodata=0,bands=2)
    value=operate(job); assert value['qc']['validPixelsPerBand']==[9,9]
    job['request']['output']='nan'
    raster(root,'input.tif',nodata=float('nan'),values=[float('nan')]+list(range(1,64)))
    assert operate(job)['prepared']['bands'][0]['noData']=='NaN'
    job['request']['output']='out2'
    monkeypatch.setattr(runtime,'no_replace',lambda *args: (_ for _ in ()).throw(OSError('injected publication failure')))
    with pytest.raises(OSError):operate(job)
    assert not (root/'out2').exists() and not list(root.glob('.raster-grid-*'))


def test_precommit_cancellation_marker(job,monkeypatch):
    root=Path(job['root']); original=runtime.count_valid
    def cancel(ds):
        result=original(ds); (root/'cancelled').write_text('cancelled');return result
    monkeypatch.setattr(runtime,'count_valid',cancel)
    refuses(job,'CANCELLED')


def test_public_source_license_hashes_and_clipping(job):
    root=Path(job['root']); public=Path(__file__).parent/'data/public';records=json.loads((public/'sources.json').read_text())['records']
    for record in records:
        data=(public/record['file']).read_bytes()
        assert len(data)==record['sizeBytes'] and hashlib.sha256(data).hexdigest()==record['sha256']
    source=(public/'byte.tif').read_bytes();(root/'input.tif').write_bytes(source)
    ds=gdal.Open(str(root/'input.tif'));gt=ds.GetGeoTransform();projection=ds.GetProjectionRef();source_pixels=ds.ReadRaster();ds.Close()
    reference=gdal.GetDriverByName('GTiff').Create(str(root/'reference.tif'),5,5,1,gdal.GDT_Byte)
    reference.SetGeoTransform((gt[0]+5*gt[1],gt[1],0,gt[3]+5*gt[5],0,gt[5]));reference.SetProjection(projection);reference.Close()
    value=operate(job)
    ds=gdal.Open(str(root/'out/image.tif'));result=ds.ReadRaster();ds.Close()
    expected=bytes(source_pixels[y*20+x] for y in range(5,10) for x in range(5,10))
    assert result==expected and value['qc']['validPixelsPerBand']==[25]
    assert (root/'input.tif').read_bytes()==source


def clip(job, wkt='MULTIPOLYGON (((1 7,5 7,5 3,1 3,1 7),(2 6,2 4,4 4,4 6,2 6)),((6 2,7 2,7 1,6 1,6 2)))', epsg=4326, **options):
    from osgeo import ogr
    root = Path(job['root'])
    path = root / 'area.gpkg'
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(epsg)
    with ogr.GetDriverByName('GPKG').CreateDataSource(str(path)) as ds:
        geom = ogr.CreateGeometryFromWkt(wkt)
        layer = ds.CreateLayer('area', crs, geom.GetGeometryType())
        feature = ogr.Feature(layer.GetLayerDefn())
        feature.SetGeometry(geom)
        assert layer.CreateFeature(feature) == 0
    job['request'] = dict(tool='raster.clip_by_polygon', input='input.tif', polygon=path.name, output='out', **options)
    return root


@pytest.mark.parametrize('crop', [False, True])
def test_polygon_parts_hole_band_masks_and_offset(job, crop):
    import numpy as np
    root = clip(job, writeMask=True, **({'cropToBounds': True} if crop else {}))
    raster(root, 'input.tif', bands=2)
    with gdal.Open(str(root/'input.tif'), gdal.GA_Update) as source:
        source.GetRasterBand(2).WriteRaster(1, 1, 1, 1, struct.pack('f', -9999))
        data = source.ReadAsArray()
    result = operate(job)
    assert result['polygon']['parts'] == 2 and result['polygon']['holes'] == 1
    assert result['qc']['coveredPixelCenters'] == 13
    assert result['qc']['validPixelsPerBand'] == [13, 12]
    expected = np.zeros((8, 8), dtype=np.uint8)
    expected[1:5, 1:5] = 1
    expected[2:4, 2:4] = 0
    expected[6, 6] = 1
    if crop:
        expected = expected[1:7, 1:7]
        data = data[:, 1:7, 1:7]
    with gdal.Open(str(root/'out/mask.tif')) as mask, gdal.Open(str(root/'out/image.tif')) as image:
        assert image.GetGeoTransform() == mask.GetGeoTransform() == (int(crop), 1, 0, 8-int(crop), 0, -1)
        assert image.GetSpatialRef().IsSame(mask.GetSpatialRef())
        assert mask.GetRasterBand(1).GetNoDataValue() is None
        np.testing.assert_array_equal(mask.ReadAsArray(), expected)
        np.testing.assert_array_equal(image.ReadAsArray(), np.where(expected, data, -9999))
    assert json.loads((root/'out/manifest.json').read_text()) == result
    for file in result['files']:
        assert hashlib.sha256((root/file['path']).read_bytes()).hexdigest() == file['sha256']


def test_polygon_center_forced_geometry_mask_and_internal_missing(job):
    root = clip(job, 'POLYGON ((0 8,1.4 8,1.4 5,0 5,0 8))', writeMask=False)
    raster(root, 'input.tif', nodata=None)
    with gdal.Open(str(root/'input.tif'), gdal.GA_Update) as ds:
        ds.CreateMaskBand(gdal.GMF_PER_DATASET)
        band = ds.GetRasterBand(1).GetMaskBand()
        band.Fill(255)
        band.WriteRaster(0, 1, 1, 1, bytes([0]))
    result = operate(job)
    assert result['qc']['coveredPixelCenters'] == 3 and result['qc']['validPixelsPerBand'] == [2]
    with gdal.Open(str(root/result['output']['mask'])) as mask, gdal.Open(str(root/'out/image.tif')) as image:
        assert mask.ReadAsArray()[:, 0].tolist() == [1, 1, 1, 0, 0, 0, 0, 0]
        assert image.GetRasterBand(1).GetMaskBand().ReadAsArray()[:, 0].tolist() == [255, 0, 255, 0, 0, 0, 0, 0]
        assert image.GetRasterBand(1).GetNoDataValue() is None
        assert image.ReadAsArray()[0, 0] == 0


def test_polygon_sentinel_no_collision_in_any_band_or_outside_crop(job):
    root = clip(job, cropToBounds=True)
    raster(root, 'input.tif', nodata=None, bands=2)
    with gdal.Open(str(root/'input.tif'), gdal.GA_Update) as ds:
        ds.GetRasterBand(2).WriteRaster(0, 0, 1, 1, struct.pack('f', -55))
    for invalid in (-55, 11, False, None, 1.1, float('inf')):
        job['request']['sentinel'] = invalid
        refuses(job, 'INVALID_SENTINEL')
    job['request']['sentinel'] = -99
    result = operate(job)
    assert result['output']['mask'] is None
    assert not (root/'out/mask.tif').exists()
    with gdal.Open(str(root/'out/image.tif')) as ds:
        assert ds.GetRasterBand(2).GetNoDataValue() == -99
        assert ds.ReadAsArray()[:, 1, 1].tolist() == [-99, -99]


@pytest.mark.parametrize('options,code', [
    ({'epsg': 3857}, 'CRS_MISMATCH_UNSUPPORTED'),
    ({'wkt': 'POINT (2 2)'}, 'INVALID_POLYGON'),
    ({'wkt': 'POLYGON ((1 1,5 5,5 1,1 5,1 1))'}, 'INVALID_POLYGON'),
    ({'wkt': 'POLYGON ((1 1,1.1 1,1.1 1.1,1 1))'}, 'NO_OVERLAP'),
    ({'wkt': 'POLYGON ((20 20,30 20,30 30,20 20))','cropToBounds': True}, 'NO_OVERLAP'),
    ({'cropToBounds': 1}, 'CONTRACT'), ({'writeMask': 'yes'}, 'CONTRACT'),
    ({'unknown': True}, 'CONTRACT'), ({'sentinel': -1}, 'INVALID_SENTINEL'),
])
def test_polygon_refusals(job, options, code):
    clip(job, **options)
    refuses(job, code)


def test_polygon_path_budget_and_snapshot(job, monkeypatch):
    root = clip(job)
    original = job['limits'].copy()
    for key, value, code in [('maxFileBytes', 2048, 'INPUT_SIZE'), ('maxCells', 63, 'INPUT_SIZE'),
                             ('maxTempBytes', 1048576, 'OUTPUT_SIZE')]:
        job['limits'][key] = value
        refuses(job, code)
        job['limits'].update(original)
    (root/'link.gpkg').symlink_to(root/'area.gpkg')
    for name, code in [('link.gpkg', 'SYMLINK'), ('../area.gpkg', 'PATH'), ('input.tif', 'PATH')]:
        job['request']['polygon'] = name
        refuses(job, code)
    job['request']['polygon'] = 'area.gpkg'
    (root/'area.gpkg-wal').touch()
    refuses(job, 'INVALID_POLYGON')
    (root/'area.gpkg-wal').unlink()
    read = b.clip_pixels
    def mutate(*args, **kwargs):
        result = read(*args, **kwargs)
        if kwargs['verify']:
            with (root/'area.gpkg').open('ab') as stream:
                stream.write(b'changed')
        return result
    monkeypatch.setattr(b, 'clip_pixels', mutate)
    refuses(job, 'CHANGED')


def test_polygon_affine_nan_and_implicit_no_mask(job):
    root = clip(job, 'POLYGON ((-2 10,12 10,12 -2,-2 -2,-2 10))')
    gt = (0, 1, .125, 8, .125, -1)
    raster(root, 'input.tif', gt=gt, nodata=float('nan'), values=[float('nan')] + list(range(1, 64)))
    result = operate(job)
    assert result['output']['mask'] is None
    assert result['qc']['validPixelsPerBand'] == [63]
    assert result['qc']['coveredPixelCenters'] == 64
    assert result['prepared']['transform'] == list(gt)
    assert result['prepared']['bands'][0]['noData'] == 'NaN'


def test_polygon_encoded_output_budget_and_cancellation(job, monkeypatch):
    root = clip(job, writeMask=True)
    job['limits']['maxTempBytes'] = 1048576 + sum((root/name).stat().st_size for name in ('input.tif', 'area.gpkg'))
    refuses(job, 'OUTPUT_SIZE')
    job['limits']['maxTempBytes'] = 67108864
    read = b.clip_pixels
    def cancel(*args, **kwargs):
        result = read(*args, **kwargs)
        (root/'cancelled').touch()
        return result
    monkeypatch.setattr(b, 'clip_pixels', cancel)
    refuses(job, 'CANCELLED')
