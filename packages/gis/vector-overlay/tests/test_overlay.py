"""Backend tests use managed QGIS via /usr/bin/python3, never pytest's interpreter."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import pytest

PACKAGE = Path(__file__).resolve().parents[1]
PYTHON = '/usr/bin/python3'


@pytest.fixture
def workspace():
    with tempfile.TemporaryDirectory(prefix='overlay-d0-', dir=os.environ['TMPDIR']) as folder:
        root = Path(folder)
        subprocess.run([PYTHON, '-I', '-B', str(PACKAGE/'tests/fixture.py'), str(root)], check=True)
        yield root


def request(root, operation='intersection', **changes):
    q = dict(operation=operation, mode='overlay', input=str(root/'a.gpkg'), layer='features', overlay=str(root/'b.gpkg'), overlayLayer='features', output=str(root/'out.gpkg'), identityChannel=str(root/'identity.json'), outputLimit=10485760, maxFields=64, maxFeatures=1000, maxComparisons=10000, qgisPrefix='/usr', qgisVersion='3.44.12-Solothurn', gdalVersion='3.11.5', geosVersion='3.14.1', qcAbsoluteAreaTolerance=0, qcRelativeAreaTolerance=0)
    q.update(changes)
    return q


def run(root, q):
    env = dict(os.environ, QT_QPA_PLATFORM='offscreen', HOME=str(root), XDG_CONFIG_HOME=str(root), XDG_DATA_HOME=str(root), XDG_CACHE_HOME=str(root), XDG_RUNTIME_DIR=str(root), QGIS_CUSTOM_CONFIG_PATH=str(root), QGIS_AUTH_DB_DIR_PATH=str(root), TMPDIR=str(root), PROJ_NETWORK='OFF', GDAL_PAM_ENABLED='NO')
    child = subprocess.run([PYTHON,'-I','-B',str(PACKAGE/'src/backend.py')], input=json.dumps(q), text=True, capture_output=True, env=env, timeout=45)
    try: result = json.loads(child.stdout)
    except ValueError: pytest.fail(f'Backend exit {child.returncode}: {child.stdout} {child.stderr}')
    return child, result


def inspect(path):
    code = '''import json,sys
from osgeo import ogr
d=ogr.Open(sys.argv[1]);l=d.GetLayer(0)
print(json.dumps([dict(area=f.GetGeometryRef().GetArea(),attributes=f.items(),wkt=f.GetGeometryRef().ExportToWkt()) for f in l]))'''
    return json.loads(subprocess.check_output([PYTHON,'-I','-B','-c',code,str(path)],text=True))


@pytest.mark.parametrize('operation,area,count', [('intersection',4,1),('union',22,3),('difference',12,1),('erase',12,1)])
def test_exact_geometry_attributes_and_unchanged_inputs(workspace, operation, area, count):
    root=workspace
    before={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (root/'a.gpkg',root/'b.gpkg')}
    q=request(root,operation)
    child,r=run(root,q)
    assert child.returncode==0, (r,child.stderr)
    assert r['qc']['operationCheck'] and r['qc']['attributesPreserved']
    rows=inspect(root/'out.gpkg')
    assert len(rows)==count and sum(f['area'] for f in rows)==area
    assert sorted(f['area'] for f in rows)==({'intersection':[4],'union':[4,6,12],'difference':[12],'erase':[12]}[operation])
    for f in rows:
        a=f['attributes']
        assert a['nullable'] is None
        if a['source_a_row'] is not None: assert a['value']==9007199254740993
        if operation in ('intersection','union'):
            assert a['overlay_nullable'] is None
            if a['source_b_row'] is not None: assert a['overlay_value']==9007199254740993
        else: assert 'overlay_name' not in a and 'source_b_row' not in a
    for p in (root/'a.gpkg',root/'b.gpkg'): assert hashlib.sha256(p.read_bytes()).hexdigest()==before[p.name]


@pytest.mark.parametrize('operation,b,area,count', [('intersection','disjoint',0,0),('intersection','touch',0,0),('intersection','contained',4,1),('union','contained',16,2),('difference','cover',0,0),('difference','disjoint',16,1),('union','disjoint',20,2),('union','empty',16,1),('intersection','empty',0,0),('difference','empty',16,1)])
def test_boundaries_and_empty(workspace,operation,b,area,count):
    child,r=run(workspace,request(workspace,operation,overlay=str(workspace/(b+'.gpkg'))))
    assert child.returncode==0,(r,child.stderr)
    rows=inspect(workspace/'out.gpkg')
    assert len(rows)==count and sum(f['area'] for f in rows)==area
    assert r['qc']['emptyResult']==(count==0)


def test_direction_is_asymmetric(workspace):
    q=request(workspace,'difference',input=str(workspace/'b.gpkg'),overlay=str(workspace/'a.gpkg'))
    child,r=run(workspace,q)
    assert child.returncode==0,(r,child.stderr)
    assert sum(f['area'] for f in inspect(workspace/'out.gpkg'))==6


@pytest.mark.parametrize('source,code',[('crs','CRS'),('other-crs','CRS'),('unknown','CRS'),('invalid','GEOMETRY'),('null','GEOMETRY'),('emptygeom','GEOMETRY'),('point','GEOMETRY'),('z','GEOMETRY'),('m','GEOMETRY'),('collision','PARAMETER'),('reserved','PARAMETER')])
def test_refusal(workspace,source,code):
    child,r=run(workspace,request(workspace,input=str(workspace/(source+'.gpkg'))))
    assert child.returncode==2 and r['error']['code']==code,(r,child.stderr)
    assert not (workspace/'out.gpkg').exists()


@pytest.mark.parametrize('changes,code',[({'maxFeatures':0},'LIMIT'),({'maxFields':3},'LIMIT'),({'maxComparisons':0},'LIMIT'),({'qgisVersion':'wrong'},'NOT_READY'),({'layer':'missing'},'LAYER')])
def test_limits_and_readiness(workspace,changes,code):
    child,r=run(workspace,request(workspace,**changes))
    assert child.returncode==2 and r['error']['code']==code,(r,child.stderr)


def test_independent_qc_detects_attribute_and_geometry_corruption(workspace):
    q=request(workspace)
    child,r=run(workspace,q);assert child.returncode==0,(r,child.stderr)
    code='''from osgeo import ogr
import sys
d=ogr.Open(sys.argv[1],1);l=d.GetLayer(0);f=l.GetNextFeature();f.SetField('name','tampered');l.SetFeature(f)
'''
    subprocess.run([PYTHON,'-I','-B','-c',code,str(workspace/'out.gpkg')],check=True)
    child,r=run(workspace,dict(q,mode='qc'))
    assert child.returncode==2 and r['error']['code']=='QC_FAILED'


@pytest.mark.parametrize('operation', ['intersection','union','difference','erase'])
def test_multiple_source_rows_and_same_side_overlaps(workspace,operation):
    q=request(workspace,operation,input=str(workspace/'same-side.gpkg'))
    child,r=run(workspace,q)
    assert child.returncode==0,(r,child.stderr)
    rows=inspect(workspace/'out.gpkg')
    assert sorted({f['attributes']['source_a_row'] for f in rows if f['attributes']['source_a_row'] is not None})==[1,2]
    if operation=='union':
        # Areas are counted per source lineage, preserving overlapping source multiplicity.
        assert len(rows)==5 and sorted(f['area'] for f in rows)==[2,4,8,8,12]


@pytest.mark.parametrize('operation', ['intersection','union','difference','erase'])
def test_both_empty_and_same_input_layers(workspace,operation):
    for index,source in enumerate(['empty','a']):
        q=request(workspace,operation,input=str(workspace/(source+'.gpkg')),overlay=str(workspace/(source+'.gpkg')),output=str(workspace/f'{index}.gpkg'))
        child,r=run(workspace,q)
        assert child.returncode==0,(r,child.stderr)
        rows=inspect(workspace/f'{index}.gpkg')
        assert sum(f['area'] for f in rows)==(16 if source=='a' and operation in ('intersection','union') else 0)


def test_explicit_geographic_planar_semantics(workspace):
    child,r=run(workspace,request(workspace,input=str(workspace/'crs.gpkg'),overlay=str(workspace/'crs.gpkg')))
    assert child.returncode==0,(r,child.stderr)
    assert r['inputA']['axisOrder']=='traditional_xy' and r['qc']['areaUnit']=='square degrees'
    assert r['warnings'] and r['scientificStatus']=='UNVERIFIED'
