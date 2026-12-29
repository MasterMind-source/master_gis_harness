"""Real backend A/B controls and QC negatives. Required launcher need not load osgeo itself."""
import hashlib
import json
import math
import os
from pathlib import Path
import runpy
import shutil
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


@pytest.fixture
def parse_worker(monkeypatch):
    runner = PACKAGE.parent / 'sandbox-runner/host/runner.py'
    monkeypatch.syspath_prepend(str(runner.parent))
    return runpy.run_path(str(runner))['parse_worker_diagnostic']


@pytest.mark.parametrize('filename,layer,code,reason,role', [
    ('missing.gpkg', 'features', 'INVALID_LAYER', 'READ_FAILED', 'layer'),
    ('empty.gpkg', 'features', 'INVALID_LAYER', 'EMPTY', 'layer'),
    ('Point-4326.gpkg', 'private_layer', 'INVALID_LAYER', 'MISSING', 'layer'),
    ('unknown.gpkg', 'features', 'UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs'),
    ('no-crs.gpkg', 'features', 'CRS_MISSING', 'MISSING', 'crs'),
    ('geographic.gpkg', 'features', 'CRS_GEOGRAPHIC_UNSUPPORTED', 'UNSUPPORTED', 'crs'),
    ('invalid-4326.gpkg', 'features', 'INVALID_GEOMETRY', 'INVALID', 'geometry'),
])
def test_vector_preflight_has_only_closed_diagnostic(datasets, parse_worker, filename, layer, code, reason, role):
    source = datasets / filename
    output = datasets / 'private-reproject.gpkg'
    request = dict(mode='vector', input=str(source), layer=layer, database=DATABASE,
                   targetCrs='EPSG:32654', output=str(output))
    child = subprocess.run([GIS, '-I', '-B', str(BACKEND)], input=json.dumps(request).encode(),
                           capture_output=True, timeout=30)
    expected = dict(code=code, phase='preflight', reason=reason, fieldRole=role)
    if role == 'geometry':
        expected['featureOrdinal'] = 1
    assert child.returncode == 1
    assert parse_worker(child.stdout) == expected
    for marker in (str(datasets), str(BACKEND), DATABASE, 'private_layer', '東京 α', '141.005', 'Traceback'):
        assert marker.encode() not in child.stdout + child.stderr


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
    value=invoke(dict(args,mode='qc'),ok=False);assert value['error']['code'] in ['QC_FAILED','INVALID_GEOMETRY','CRS_MISMATCH']


@pytest.mark.parametrize('points',[[],[[141,35,0]],[[141,35],[141,95]],[[35,141]],[[float('inf'),35]],[[True,35]],[[141,35]]*1001])
def test_point_failures_have_no_partial_points(points):invoke(point_request(points),ok=False)


def test_point_limit_and_unavailable_database():
    assert len(invoke(point_request([[141,35]]*1000))['points'])==1000
    run=subprocess.run([GIS,'-I','-B',str(BACKEND)],input=json.dumps(dict(point_request([[141,35]]),database='/missing/proj.db')),text=True,capture_output=True,timeout=30)
    assert run.returncode!=0 and json.loads(run.stdout)['error']['code']=='BACKEND_UNAVAILABLE'


def test_fixture_identities():
    root=PACKAGE/'tests/data';record=json.loads((root/'sources.json').read_text())
    for name,facts in record['files'].items():assert hashlib.sha256((root/name).read_bytes()).hexdigest()==facts['sha256']


@pytest.fixture
def coordinate_artifact_host(tmp_path):
    """Match the built sandbox runner to its Python host in a private peer tree."""
    repo = PACKAGE.parents[2]
    host = tmp_path / 'artifact-host'
    host.mkdir()
    for name in ('.git', 'node_modules', 'vendor'):
        (host / name).symlink_to(repo / name, target_is_directory=(repo / name).is_dir())

    packages = host / 'packages'
    gis = packages / 'gis'
    gis.mkdir(parents=True)
    for owner in (repo / 'packages').iterdir():
        if owner.is_dir() and owner.name != 'gis':
            (packages / owner.name).symlink_to(owner, target_is_directory=True)
    for peer in (repo / 'packages/gis').iterdir():
        if peer.is_dir() and peer.name != 'sandbox-runner':
            (gis / peer.name).symlink_to(peer, target_is_directory=True)

    source = repo / 'packages/gis/sandbox-runner'
    runner = gis / source.name
    lib = runner / 'lib'
    lib.mkdir(parents=True)
    shutil.copy2(source / 'package.json', runner)
    shutil.copytree(source / 'host', runner / 'host', ignore=shutil.ignore_patterns('__pycache__'))
    for name in ('hardware', 'tests'):
        (runner / name).symlink_to(source / name, target_is_directory=True)
    (lib / 'types').symlink_to(source / 'lib/types', target_is_directory=True)

    modules = runner / 'node_modules'
    scope = modules / '@deepseek-ai'
    scope.mkdir(parents=True)
    for dependency in ('cordis', 'dsh-tools', 'schemastery'):
        (scope / dependency).symlink_to(source / 'node_modules/@deepseek-ai' / dependency, target_is_directory=True)
    (scope / 'dsh-llm').symlink_to(repo / 'packages/llm/llm', target_is_directory=True)
    (modules / 'zod').symlink_to(source / 'node_modules/zod', target_is_directory=True)

    esbuild = next((repo / 'node_modules/.pnpm').glob('esbuild@0.28.2/node_modules/esbuild/bin/esbuild'))
    subprocess.run([str(esbuild), str(source / 'src/index.ts'), '--bundle', '--platform=node',
                    '--format=esm', '--packages=external', '--external:@deepseek-ai/*',
                    f'--outfile={lib / "index.js"}'],
                   check=True, capture_output=True, timeout=30)
    return host


def test_c_actual_native_package(tmp_path, coordinate_artifact_host):
    output = Path(os.environ.get('GIS_TASK_OUTPUT', str(tmp_path))) / 'pytest-native-host'
    broker_hook = tmp_path / 'native-test-broker.mjs'
    broker_hook.write_text("""
import { mkdtemp } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { beforeEach, afterEach } from 'node:test'

if (process.argv[1]?.endsWith('/native.test.mjs')) {
  const key = 'GIS_RESOURCE_BROKER_DB'
  const prefix = fileURLToPath(new URL('./broker-', import.meta.url))
  let previous
  beforeEach(async () => {
    previous = process.env[key]
    process.env[key] = join(await mkdtemp(prefix), 'resources.sqlite')
  })
  afterEach(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}
""")
    node_options = f"{os.environ.get('NODE_OPTIONS', '')} --import={broker_hook.as_uri()}".strip()
    env = dict(os.environ, NODE_OPTIONS=node_options)
    result = subprocess.run([sys.executable, str(PACKAGE / 'test-isolated.py'), '--host',
                             str(coordinate_artifact_host), '--output', str(output)],
                            env=env, text=True, capture_output=True, timeout=180)
    assert result.returncode==0,result.stdout+result.stderr
    report=json.loads((output/'coordinate-results.json').read_text());assert report['instanceRemoved']
    assert len(report['runs'])==4 and all(v['returncode']==0 for v in report['runs'])


@pytest.mark.parametrize('point,source,target',[([100000,0],'EPSG:32654','EPSG:4326'),([900000,9400000],'EPSG:32654','EPSG:4326')])
def test_inclusive_projected_bounds(point,source,target):
    assert invoke(point_request([point],source,target))['ok']


@pytest.mark.parametrize('source,target',[('EPSG:4326','EPSG:4326'),('EPSG:3857','EPSG:32654'),('','EPSG:4326')])
def test_unsupported_crs_has_no_partial_result(source,target):
    assert invoke(point_request([[141,35]],source,target),ok=False)['error']['code'] == ('UNSUPPORTED_CRS' if source else 'CRS_MISSING')


@pytest.mark.parametrize('change',[{'axisOrder':'lat_lon'},{'extra':1}])
def test_backend_strict_point_fields(change):
    assert invoke(dict(point_request([[141,35]]),**change),ok=False)['error']['code']=='INVALID_INPUT'

@pytest.mark.parametrize('key,value', [('maxFeatures', 1), ('maxWkbBytes', 41), ('maxFileBytes', 100), ('maxFeatures', 100001)])
def test_stream_limits(datasets, key, value):
    limits = dict(maxFeatures=100000, maxWkbBytes=64 << 20, maxFileBytes=128 << 20)
    limits[key] = value
    result = invoke(dict(mode='vector', input=str(datasets/'Point-4326.gpkg'), layer='features',
                         targetCrs='EPSG:32654', output=str(datasets/f'{key}-{value}.gpkg'), limits=limits), ok=False)
    assert result['error']['code'] == ('INVALID_INPUT' if value == 100001 else 'RESOURCE_LIMIT')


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
    assert invoke(outside, ok=False)['error']['code'] == 'INVALID_GEOMETRY'
    assert not Path(outside['output']).exists()
