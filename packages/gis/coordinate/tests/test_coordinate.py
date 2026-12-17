"""Real backend A/B controls and QC negatives. Required launcher need not load osgeo itself."""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import pytest

PACKAGE=Path(__file__).resolve().parents[1]
BACKEND=PACKAGE/'src/backend.py'
GIS='/usr/bin/python3'
DATABASE='/usr/share/proj/proj.db'


def invoke(request, ok=True):
    result=subprocess.run([GIS,'-I','-B',str(BACKEND)],input=json.dumps(dict(request,database=DATABASE)),text=True,capture_output=True,timeout=30)
    value=json.loads(result.stdout)
    assert (result.returncode==0)==ok,(result.returncode,result.stdout,result.stderr)
    if not ok: assert 'error' in value and 'points' not in value
    return value


@pytest.fixture(scope='module')
def datasets(tmp_path_factory):
    root=tmp_path_factory.mktemp('coordinate-backend')
    subprocess.run([GIS,'-I','-B',str(PACKAGE/'tests/fixture.py'),str(root)],check=True,capture_output=True,timeout=30)
    return root


def point_request(points, source='EPSG:4326', target='EPSG:32654'):
    return dict(mode='points',sourceCrs=source,targetCrs=target,axisOrder='traditional_xy',points=points)


def independent_utm54(lon,lat):
    """Test-only Snyder USGS PP1395 transverse Mercator series (8-9..8-15), WGS84.

    Independent arithmetic, no GIS library; truncated series used only within 1.25 degrees
    of central meridian and latitude <=36 in these controls. Tolerance 0.002 metres.
    """
    a=6378137.;f=1/298.257223563;e2=f*(2-f);ep2=e2/(1-e2)
    phi=math.radians(lat);A=math.cos(phi)*math.radians(lon-141)
    N=a/math.sqrt(1-e2*math.sin(phi)**2);T=math.tan(phi)**2;C=ep2*math.cos(phi)**2
    M=a*((1-e2/4-3*e2**2/64-5*e2**3/256)*phi-(3*e2/8+3*e2**2/32+45*e2**3/1024)*math.sin(2*phi)+(15*e2**2/256+45*e2**3/1024)*math.sin(4*phi)-(35*e2**3/3072)*math.sin(6*phi))
    return [500000+.9996*N*(A+(1-T+C)*A**3/6+(5-18*T+T*T+72*C-58*ep2)*A**5/120),.9996*(M+N*math.tan(phi)*(A*A/2+(5-T+9*C+4*C*C)*A**4/24+(61-58*T+T*T+600*C-330*ep2)*A**6/720))]


def test_a_backend_poc_independent_controls_and_operation(tmp_path):
    controls=[[141,0],[141,35],[139.75,35.68],[142,36]]
    result=invoke(point_request(controls))
    errors=[]
    for point,actual in zip(controls,result['points']):
        expected=independent_utm54(*point);error=math.dist(expected,actual);errors.append(error);assert error<.002,(point,expected,actual)
    assert result['operation']['databaseIdentity']=='sha256:'+hashlib.sha256(Path(DATABASE).read_bytes()).hexdigest()
    assert result['operation']['grids']==[] and result['operation']['ballpark'] is False
    assert result['operation']['networkEnabled'] is False
    assert result['scientificStatus']=='UNVERIFIED'
    inverse=invoke(point_request(result['points'],'EPSG:32654','EPSG:4326'))
    for expected,actual in zip(controls,inverse['points']):assert math.dist(expected,actual)<1e-8
    evidence=Path(os.environ.get('GIS_TASK_OUTPUT',str(tmp_path)))/'backend-poc.json'
    evidence.write_text(json.dumps({'result':result,'controls':controls,'independentOracle':'Snyder PP1395 test-only series; no PROJ/OSR','errorsMetres':errors,'maxErrorMetres':max(errors),'toleranceMetres':.002},indent=2)+'\n')


def test_d1_official_sample_and_d2_real_business(datasets):
    sample=json.loads((PACKAGE/'tests/data/D1-proj-utm.json').read_text())
    result=invoke(point_request([sample['zone54Input']]))
    assert math.dist(result['points'][0],sample['expected'])<.001
    src=PACKAGE/'tests/data/D2-tokyo.geojson';dest=datasets/'D2-tokyo.gpkg'
    subprocess.run([GIS,'-I','-B','-c','from osgeo import gdal;import sys;gdal.UseExceptions();gdal.VectorTranslate(sys.argv[2],sys.argv[1],format="GPKG",layerName="features",dstSRS="EPSG:4326")',str(src),str(dest)],check=True,capture_output=True,timeout=30)
    before=hashlib.sha256(dest.read_bytes()).hexdigest()
    args=dict(mode='vector',input=str(dest),layer='features',targetCrs='EPSG:32654',output=str(datasets/'D2-projected.gpkg'))
    result=invoke(args);assert result['qc']['passed'] and result['qc']['featureCount']==1
    assert hashlib.sha256(dest.read_bytes()).hexdigest()==before
    reverse=invoke(dict(args,input=args['output'],layer='reproject',targetCrs='EPSG:4326',output=str(datasets/'D2-reverse.gpkg')));assert reverse['qc']['passed']


@pytest.mark.parametrize('family',['Point','LineString','Polygon','MultiPoint','MultiLineString','MultiPolygon'])
@pytest.mark.parametrize('epsg',[4326,32654])
def test_b_full_geometry_attribute_qc(datasets,family,epsg):
    args=dict(mode='vector',input=str(datasets/f'{family}-{epsg}.gpkg'),layer='features',targetCrs=f'EPSG:{32654 if epsg==4326 else 4326}',output=str(datasets/f'B-{family}-{epsg}.gpkg'))
    value=invoke(args);assert value['qc']['passed'] and value['qc']['featureCount']==2
    assert value['qc']['uniqueInputRows'] and value['qc']['completeInputChecked']
    assert value['qc']['maxError']<=value['qc']['tolerance']


@pytest.mark.parametrize('mutation',['attribute','vertex','duplicate','field','count','crs'])
def test_full_qc_rejects_mutation(datasets,mutation):
    out=datasets/f'tamper-{mutation}.gpkg'
    args=dict(mode='vector',input=str(datasets/'Point-4326.gpkg'),layer='features',targetCrs='EPSG:32654',output=str(out));invoke(args)
    code='''from osgeo import ogr;import sys
ogr.UseExceptions();d=ogr.Open(sys.argv[1],1);l=d.GetLayerByName('reproject');mode=sys.argv[2];features=list(l)
if mode=='attribute':features[0].SetField('name','changed');l.SetFeature(features[0])
if mode=='vertex':
 g=features[0].GetGeometryRef().Clone();g.SetPoint_2D(0,500001,3873043);features[0].SetGeometry(g);l.SetFeature(features[0])
if mode=='duplicate':
 features[1].SetField('count',0);l.SetFeature(features[1])
if mode=='field':
 features=None;l.CreateField(ogr.FieldDefn('extra',ogr.OFTString))
if mode=='count':l.DeleteFeature(features[0].GetFID())
if mode=='crs':d.ExecuteSQL("UPDATE gpkg_geometry_columns SET srs_id=4326 WHERE table_name='reproject'")
features=None;l=None;d=None'''
    subprocess.run([GIS,'-I','-B','-c',code,str(out),mutation],check=True,capture_output=True,timeout=30)
    value=invoke(dict(args,mode='qc'),ok=False);assert value['error']['code'] in ['QC_FAILED','RANGE','CRS']


@pytest.mark.parametrize('points',[[],[[141,35,0]],[[141,35],[141,95]],[[35,141]],[[float('inf'),35]],[[True,35]],[[141,35]]*1001])
def test_point_failures_have_no_partial_points(points):invoke(point_request(points),ok=False)


def test_point_limit_and_unavailable_database():
    assert len(invoke(point_request([[141,35]]*1000))['points'])==1000
    run=subprocess.run([GIS,'-I','-B',str(BACKEND)],input=json.dumps(dict(point_request([[141,35]]),database='/missing/proj.db')),text=True,capture_output=True,timeout=30)
    assert run.returncode!=0 and json.loads(run.stdout)['error']['code']=='OPERATION_UNVERIFIED'


def test_fixture_identities():
    root=PACKAGE/'tests/data';record=json.loads((root/'sources.json').read_text())
    for name,facts in record['files'].items():assert hashlib.sha256((root/name).read_bytes()).hexdigest()==facts['sha256']


def test_c_actual_native_package(tmp_path):
    repo=PACKAGE.parents[2];output=Path(os.environ.get('GIS_TASK_OUTPUT',str(tmp_path)))/'pytest-native-host'
    result=subprocess.run([sys.executable,str(PACKAGE/'test-isolated.py'),'--host',str(repo),'--output',str(output)],text=True,capture_output=True,timeout=180)
    assert result.returncode==0,result.stdout+result.stderr
    report=json.loads((output/'coordinate-results.json').read_text());assert report['instanceRemoved']
    assert len(report['runs'])==4 and all(v['returncode']==0 for v in report['runs'])


@pytest.mark.parametrize('point,source,target',[([100000,0],'EPSG:32654','EPSG:4326'),([900000,9400000],'EPSG:32654','EPSG:4326')])
def test_inclusive_projected_bounds(point,source,target):
    assert invoke(point_request([point],source,target))['ok']


@pytest.mark.parametrize('source,target',[('EPSG:4326','EPSG:4326'),('EPSG:3857','EPSG:32654'),('','EPSG:4326')])
def test_unsupported_crs_has_no_partial_result(source,target):
    assert invoke(point_request([[141,35]],source,target),ok=False)['error']['code']=='UNSUPPORTED_CRS'


@pytest.mark.parametrize('change',[{'axisOrder':'lat_lon'},{'extra':1}])
def test_backend_strict_point_fields(change):
    assert invoke(dict(point_request([[141,35]]),**change),ok=False)['error']['code']=='INVALID_ARGUMENT'

@pytest.mark.parametrize('key,value', [('maxFeatures', 1), ('maxWkbBytes', 41), ('maxFileBytes', 100), ('maxFeatures', 100001)])
def test_stream_limits(datasets, key, value):
    limits = dict(maxFeatures=100000, maxWkbBytes=64 << 20, maxFileBytes=128 << 20)
    limits[key] = value
    result = invoke(dict(mode='vector', input=str(datasets/'Point-4326.gpkg'), layer='features',
                         targetCrs='EPSG:32654', output=str(datasets/f'{key}-{value}.gpkg'), limits=limits), ok=False)
    assert result['error']['code'] in ('CONFIG', 'GEOMETRY', 'INPUT_SIZE', 'COUNT')


def test_zone18_streamed_layer_and_extent_rejection(datasets):
    source = datasets / 'zone18.gpkg'
    subprocess.run([GIS, '-I', '-B', '-c', """
from osgeo import ogr, osr
import sys
ogr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(4326)
with ogr.GetDriverByName('GPKG').CreateDataSource(sys.argv[1]) as ds:
    layer = ds.CreateLayer('features', srs, ogr.wkbPoint)
    for wkt in ('POINT (-75 40)', 'POINT (-74 41)'):
        feature = ogr.Feature(layer.GetLayerDefn())
        feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        layer.CreateFeature(feature)
""", str(source)], check=True, timeout=30)
    args = dict(mode='vector', input=str(source), layer='features', targetCrs='EPSG:26918',
                output=str(datasets / 'projected-zone18.gpkg'))
    result = invoke(args)
    assert result['qc']['passed'] and result['qc']['featureCount'] == 2
    assert result['qc']['crs'] == 'EPSG:26918' and not result['operation']['ballpark']
    outside = dict(args, input=str(datasets / 'Point-4326.gpkg'), output=str(datasets / 'outside.gpkg'))
    assert invoke(outside, ok=False)['error']['code'] == 'RANGE'
    assert not Path(outside['output']).exists()
