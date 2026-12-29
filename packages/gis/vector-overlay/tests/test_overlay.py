"""Backend tests use managed QGIS via /usr/bin/python3, never pytest's interpreter."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import pytest

PACKAGE = Path(__file__).resolve().parents[1]
PYTHON = '/usr/bin/python3'


@pytest.fixture
def workspace(tmp_path):
    subprocess.run([PYTHON, '-I', '-B', str(PACKAGE/'tests/fixture.py'), str(tmp_path)], check=True)
    return tmp_path


@pytest.fixture
def parse_worker(monkeypatch):
    runner = PACKAGE.parent / 'sandbox-runner/host/runner.py'
    monkeypatch.syspath_prepend(str(runner.parent))
    return runpy.run_path(str(runner))['parse_worker_diagnostic']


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


@pytest.mark.parametrize('source,code,reason', [
    ('missing', 'INVALID_LAYER', 'READ_FAILED'),
    ('crs', 'CRS_MISMATCH', 'MISMATCH'), ('other-crs', 'CRS_MISMATCH', 'MISMATCH'),
    ('invalid', 'INVALID_GEOMETRY', 'INVALID'), ('null', 'INVALID_GEOMETRY', 'NULL_GEOMETRY'),
    ('emptygeom', 'INVALID_GEOMETRY', 'EMPTY_GEOMETRY'), ('point', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'),
    ('mixed', 'HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES'),
    ('collection', 'HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION'),
    ('z', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'), ('m', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'),
    ('collision', 'FIELD_CONFLICT', 'CONFLICT'), ('reserved', 'FIELD_CONFLICT', 'RESERVED'),
    ('quoted-field', 'SCHEMA_INVALID', 'INVALID'), ('control-field', 'SCHEMA_INVALID', 'INVALID'),
    ('control-value', 'SCHEMA_MISMATCH', 'RULE_VIOLATION'),
])
def test_refusal(workspace, parse_worker, source, code, reason):
    q = request(workspace, input=str(workspace / (source + '.gpkg')))
    child, r = run(workspace, q)
    assert child.returncode == 2
    assert parse_worker(child.stdout.encode()) == r['error']
    assert (r['error']['code'], r['error']['phase'], r['error']['reason']) == (code, 'preflight', reason)
    for marker in (str(workspace), str(PACKAGE), 'feature-1', '9007199254740993', 'private_overlay_feature', 'Traceback'):
        assert marker not in child.stdout + child.stderr
    assert not (workspace/'out.gpkg').exists()


@pytest.mark.parametrize('source, code', [
    ('unknown', 'CRS_MISSING'), ('feet', 'UNSUPPORTED_CRS'), ('geographic-3d', 'CRS_GEOGRAPHIC_UNSUPPORTED'),
])
def test_unsupported_crs_with_identical_inputs(workspace, parse_worker, source, code):
    path = str(workspace/(source + '.gpkg'))
    child, r = run(workspace, request(workspace, input=path, overlay=path))
    assert child.returncode == 2 and r['error']['code'] == code, (r, child.stderr)
    assert parse_worker(child.stdout.encode()) == r['error']
    assert not (workspace/'out.gpkg').exists()


@pytest.mark.parametrize('changes,code',[({'maxFeatures':0},'RESOURCE_LIMIT'),({'maxFields':3},'RESOURCE_LIMIT'),({'maxComparisons':0},'RESOURCE_LIMIT'),({'qgisVersion':'wrong'},'BACKEND_UNAVAILABLE'),({'layer':'missing'},'INVALID_LAYER'),({'layer':'地块'},'INVALID_LAYER')])
def test_limits_and_readiness(workspace,changes,code):
    child,r=run(workspace,request(workspace,**changes))
    assert child.returncode==2 and r['error']['code']==code,(r,child.stderr)


def test_overlay_prefix_counts_toward_field_name_byte_limit(workspace):
    q = request(workspace, overlay=str(workspace/'long-field.gpkg'))
    child, r = run(workspace, q)
    assert child.returncode == 2
    assert r['error'] == dict(code='SCHEMA_INVALID', phase='preflight', reason='LIMIT_EXCEEDED', fieldRole='output')
    assert not (workspace/'out.gpkg').exists()


def test_union_budget_counts_both_directions(workspace):
    q = request(workspace, 'union', input=str(workspace/'same-side.gpkg'), maxComparisons=3)
    child, r = run(workspace, q)
    assert child.returncode == 2
    assert r['error'] == dict(code='RESOURCE_LIMIT', phase='preflight', reason='LIMIT_EXCEEDED')
    assert not (workspace/'out.gpkg').exists()
    child, r = run(workspace, dict(q, maxComparisons=4))
    assert child.returncode == 0 and r['qc']['comparisons'] == 4, (r, child.stderr)


@pytest.mark.parametrize('operation,epsg,areas,area_unit', [
    ('intersection', 32650, [4], 'square metres'),
    ('union', 3857, [4, 6, 12], 'square metres'),
    ('difference', 4547, [12], 'square metres'),
    ('erase', 26918, [12], 'square metres'),
    ('intersection', 4490, [4], 'square degrees'),
])
def test_chinese_fields_in_supported_crs(tmp_path, operation, epsg, areas, area_unit):
    subprocess.run([PYTHON, '-I', '-B', str(PACKAGE/'tests/fixture.py'), str(tmp_path), str(epsg)], check=True)
    q = request(tmp_path, operation)
    child, r = run(tmp_path, q)
    crs = f'EPSG:{epsg}'
    assert child.returncode == 0, (r, child.stderr)
    assert r['inputA']['crs'] == r['inputB']['crs'] == r['output']['crs'] == crs
    assert r['output']['layer'] == 'overlay'
    assert r['qc']['areaUnit'] == area_unit and r['qc']['geometryValid'] and r['qc']['attributesPreserved']
    assert bool(r['warnings']) == (area_unit == 'square degrees')
    rows = inspect(tmp_path/'out.gpkg')
    assert sorted(row['area'] for row in rows) == areas
    for row in rows:
        attrs = row['attributes']
        assert attrs['地块名称'] == ("甲'号地块" if attrs['source_a_row'] else None)
        if operation in ('intersection', 'union'):
            assert attrs['overlay_洪水等级'] == ('高风险（一级）' if attrs['source_b_row'] else None)
        else:
            assert 'overlay_洪水等级' not in attrs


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
