import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / 'src'))
import backend

@pytest.fixture(scope='module')
def data(tmp_path_factory):
    root=tmp_path_factory.mktemp('topology')
    subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('fixture.py')), str(root)], check=True)
    return root

def request(root, layer='features', rules=('geometry_validity',), name='bowtie.gpkg', domain=None, **kw):
    r={'input':str(root/name),'layer':layer,'rules':list(rules),'ruleSetVersion':'topology-v1','maxIssues':100,'maxFeatures':100,'maxPairs':100,'maxVertices':1000,**kw}
    if domain:r['domain']={'input':str(root/'domain.gpkg'),'layer':'coverage'}
    return r


@pytest.fixture
def parse_worker(monkeypatch):
    runner = Path(__file__).resolve().parents[2] / 'sandbox-runner/host/runner.py'
    monkeypatch.syspath_prepend(str(runner.parent))
    return runpy.run_path(str(runner))['parse_worker_diagnostic']


@pytest.mark.parametrize('case,code,reason,role', [
    ('rule', 'TOPOLOGY_INVALID', 'RULE_VIOLATION', None),
    ('outside', 'TOPOLOGY_INVALID', 'RULE_VIOLATION', 'geometry'),
    ('gap-domain', 'TOPOLOGY_INVALID', 'EMPTY', 'layer'),
    ('crs', 'CRS_MISMATCH', 'MISMATCH', 'crs'),
    ('layer', 'INVALID_LAYER', 'MISSING', 'layer'),
    ('collection', 'HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', 'geometry'),
    ('mixed', 'HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES', 'geometry'),
    ('nonfinite', 'INVALID_GEOMETRY', 'INVALID', 'geometry'),
])
def test_cli_refusal_has_only_closed_diagnostic(data, parse_worker, case, code, reason, role):
    coverage = ('must_not_have_gaps',) if case == 'gap-domain' else ('must_not_overlap',)
    if case == 'rule':
        q = request(data, rules=('private_topology_rule',))
    elif case == 'outside':
        q = request(data, name='contain.gpkg', rules=coverage, domain=True)
    elif case == 'gap-domain':
        q = request(data, name='shared.gpkg', rules=coverage, domain=True)
        q['domain']['input'] = str(data / 'empty-domain.gpkg')
    elif case == 'crs':
        q = request(data, name='shared.gpkg', rules=coverage, domain=True)
        q['domain']['input'] = str(data / 'mixed-domain.gpkg')
    elif case == 'layer':
        q = request(data, layer='private_missing_layer')
    elif case == 'mixed':
        q = request(data, name='mixed.gpkg', rules=coverage, domain=True)
    else:
        q = request(data, name=case + '.gpkg')

    backend_path = str(Path(backend.__file__).resolve())
    child = subprocess.run([sys.executable, '-I', '-B', backend_path], input=json.dumps(q).encode(),
                           capture_output=True, timeout=30)
    expected = dict(code=code, phase='preflight', reason=reason)
    if role:
        expected['fieldRole'] = role
    if case == 'nonfinite':
        expected['featureOrdinal'] = 1
    assert child.returncode == 1
    assert parse_worker(child.stdout) == expected
    for marker in (str(data), backend_path, 'private_topology_rule', 'private_missing_layer',
                   'private_topology_feature', 'Traceback'):
        assert marker.encode() not in child.stdout + child.stderr

def test_bowtie_point_and_line_rule_distinction(data):
    r=backend.diagnose(request(data,rules=('geometry_validity','self_intersection')))
    assert [(x['ruleId'],x['featureFids']) for x in r['issues']]==[('geometry_validity',['11']),('self_intersection',['11'])]
    assert r['issues'][1]['location']['coordinates']==[1.0,1.0]
    line=backend.diagnose(request(data,rules=('geometry_validity','self_intersection'),name='line.gpkg'))
    assert line['validationStatus']=='passed'

def test_overlap_gap_and_exact_touch(data):
    overlap=backend.diagnose(request(data,rules=('must_not_overlap',),name='overlap.gpkg',domain=True))
    issue=overlap['issues'][0]
    assert issue['featureFids']==['21','22'] and issue['area']==2
    gap=backend.diagnose(request(data,rules=('must_not_have_gaps',),name='gap.gpkg',domain=True))
    assert gap['issues'][0]['area']==2 and gap['issues'][0]['ruleId']=='must_not_have_gaps'
    shared=backend.diagnose(request(data,rules=('must_not_overlap',),name='shared.gpkg',domain=True))
    assert shared['validationStatus']=='passed'
    with pytest.raises(backend.Refusal,match='covered by'):
        backend.diagnose(request(data,rules=('must_not_overlap',),name='contain.gpkg',domain=True))

def test_denials_and_bounded_issue_truth(data):
    with pytest.raises(backend.Refusal,match='explicit valid projected'):
        backend.diagnose(request(data,rules=('must_not_have_gaps',)))
    with pytest.raises(backend.Refusal):backend.validate_request({**request(data), 'rules':['__import__']})
    a=request(data,rules=('geometry_validity','self_intersection'),maxIssues=1)
    r=backend.diagnose(a)
    assert r['validationStatus']=='incomplete' and not r['execution']['scanComplete'] and r['execution']['featureScanComplete'] and r['summary']['issueTotal']==2 and r['summary']['returned']==1 and r['summary']['truncated']

def test_input_unchanged(data):
    p=data/'overlap.gpkg';before=hashlib.sha256(p.read_bytes()).hexdigest()
    backend.diagnose(request(data,rules=('must_not_overlap',),name='overlap.gpkg',domain=True))
    assert hashlib.sha256(p.read_bytes()).hexdigest()==before

@pytest.mark.parametrize('name', ['null.gpkg','empty.gpkg','nonself-invalid.gpkg'])
def test_self_intersection_unassessed_is_never_clean(data,name):
    r=backend.diagnose(request(data,name=name,rules=('self_intersection',)))
    assert r['validationStatus']=='incomplete'
    assert r['rules']['self_intersection']['unassessedFeatures']==1
    assert r['execution']['featureScanComplete'] and not r['execution']['scanComplete']
    assert r['summary']['issueTotal']==0

def test_self_intersection_line_is_explicitly_not_applicable(data):
    r=backend.diagnose(request(data,name='line.gpkg',rules=('self_intersection',)))
    assert r['rules']['self_intersection']['notApplicableFeatures']==1
    assert r['rules']['self_intersection']['applicableFeatures']==0

@pytest.mark.parametrize('name', ['bowtie.gpkg','null.gpkg','empty.gpkg','nonself-invalid.gpkg'])
def test_invalid_blocks_all_coverage_rules(data,name):
    r=backend.diagnose(request(data,name=name,rules=('must_not_overlap','must_not_have_gaps'),domain=True))
    assert r['validationStatus']=='incomplete' and r['execution']['featureScanComplete']
    assert not r['execution']['scanComplete'] and r['execution']['checkedPairs']==0
    assert all(s['state']=='blocked_invalid_features' for s in r['rules'].values())

def test_containment_equal_and_domain_boundary_are_exact(data):
    for name,area in [('contain.gpkg',1),('equal.gpkg',1)]:
        a=request(data,name=name,rules=('must_not_overlap',),domain=True)
        a['domain']['input']=str(data/'large-domain.gpkg')
        r=backend.diagnose(a)
        assert r['summary']['issueTotal']==1 and r['issues'][0]['area']==area
        assert r['execution']['checkedPairs']==1
    r=backend.diagnose(request(data,name='domain-equal.gpkg',rules=('must_not_have_gaps','must_not_overlap'),domain=True))
    assert r['validationStatus']=='passed'

def test_empty_source_and_domain_policy(data):
    r=backend.diagnose(request(data,name='empty-source.gpkg',rules=('must_not_have_gaps',),domain=True))
    assert r['issues'][0]['area']==6 and r['execution']['checkedFeatures']==0
    a=request(data,name='shared.gpkg',rules=('must_not_overlap',),domain=True)
    a['domain']['input']=str(data/'empty-domain.gpkg')
    with pytest.raises(backend.Refusal,match='exactly one'):backend.diagnose(a)

@pytest.mark.parametrize('name', ['z.gpkg','m.gpkg','unknown.gpkg','nonfinite.gpkg'])
def test_unsupported_geometry_refused(data,name):
    with pytest.raises(backend.Refusal):backend.diagnose(request(data,name=name))

def test_geographic_mixed_crs_and_layer_refusal(data):
    with pytest.raises(backend.Refusal,match='projected'):backend.diagnose(request(data,name='geographic.gpkg',rules=('must_not_overlap',),domain=True))
    a=request(data,name='shared.gpkg',rules=('must_not_overlap',),domain=True);a['domain']['input']=str(data/'mixed-domain.gpkg')
    with pytest.raises(backend.Refusal,match='equivalent'):backend.diagnose(a)
    with pytest.raises(backend.Refusal,match='absent'):backend.diagnose(request(data,layer='missing'))

@pytest.mark.parametrize('budget,value', [('maxFeatures',1),('maxPairs',1),('maxVertices',4)])
def test_full_scan_budgets_refuse_instead_of_sampling(data,tmp_path,budget,value):
    # Three polygons are needed to exceed the smallest legal pair cap.
    import shutil,sqlite3
    p=tmp_path/'pairs.gpkg';shutil.copyfile(data/'shared.gpkg',p)
    if budget=='maxPairs':
        from osgeo import ogr
        ds=ogr.Open(str(p),1);layer=ds.GetLayerByName('features');f=ogr.Feature(layer.GetLayerDefn());f.SetFID(33);f.SetGeometry(ogr.CreateGeometryFromWkt('POLYGON((2 0,3 0,3 1,2 1,2 0))'));assert layer.CreateFeature(f)==0;ds=None
    a=request(data,name='shared.gpkg',rules=('must_not_overlap',),domain=True,**{budget:value});a['input']=str(p)
    with pytest.raises(backend.Refusal,match='budget'):backend.diagnose(a)

@pytest.mark.parametrize('hazard', ['view','extension','sidecar','malformed'])
def test_sqlite_and_live_sidecars_refused(data,tmp_path,hazard):
    import shutil,sqlite3
    p=tmp_path/'bad.gpkg';shutil.copyfile(data/'shared.gpkg',p)
    if hazard=='sidecar':Path(str(p)+'-wal').write_bytes(b'writer')
    elif hazard=='malformed':p.write_bytes(b'not a database')
    else:
        with sqlite3.connect(p) as db:
            if hazard=='view':db.execute('CREATE VIEW unsafe AS SELECT * FROM features')
            else:db.execute("INSERT INTO gpkg_extensions VALUES ('features','geom','untrusted_extension','https://example.invalid','read-write')")
    a=request(data);a['input']=str(p)
    with pytest.raises(backend.Refusal):backend.diagnose(a)

def test_ogr_reference_and_entire_inputs_unchanged(data):
    from osgeo import ogr
    paths=[data/'overlap.gpkg',data/'gap.gpkg',data/'domain.gpkg']
    before={p:hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}
    d=ogr.Open(str(paths[0]));l=d.GetLayerByName('features');fa=l.GetFeature(21);fb=l.GetFeature(22);a=fa.GetGeometryRef().Clone();b=fb.GetGeometryRef().Clone()
    # Independent API route, same GEOS family; rectangle arithmetic gives (2-1)*2.
    assert a.Intersection(b).Area()==(2-1)*2==2
    domain_ds=ogr.Open(str(paths[2]));df=domain_ds.GetLayerByName('coverage').GetFeature(99);domain=df.GetGeometryRef().Clone()
    gap_ds=ogr.Open(str(paths[1]));g=gap_ds.GetLayerByName('features');lf=g.GetFeature(41);rf=g.GetFeature(42);left=lf.GetGeometryRef().Clone();right=rf.GetGeometryRef().Clone()
    assert domain.Difference(left.Union(right)).Area()==3*2-1*2-1*2==2
    for name,rule in [('overlap.gpkg','must_not_overlap'),('gap.gpkg','must_not_have_gaps')]:backend.diagnose(request(data,name=name,rules=(rule,),domain=True))
    assert before=={p:hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}

@pytest.mark.parametrize('sql', [
    'CREATE TRIGGER trigger_untrusted AFTER INSERT ON features BEGIN SELECT 1; END',
    'CREATE TRIGGER gpkg_untrusted AFTER INSERT ON features BEGIN SELECT 1; END',
    'CREATE TRIGGER rtree_untrusted AFTER INSERT ON features BEGIN SELECT 1; END',
    'CREATE TRIGGER audit AFTER INSERT ON features BEGIN SELECT 1; END',
    'CREATE VIRTUAL TABLE rtree_untrusted USING fts5(payload)',
    'CREATE VIRTUAL TABLE notes USING fts5(payload)',
    'CREATE VIRTUAL TABLE rtree_notes USING rtree(id,minx,maxx,miny,maxy)',
    'CREATE TABLE notes(payload TEXT)',
    'DROP TRIGGER trigger_insert_feature_count_features; CREATE TRIGGER trigger_insert_feature_count_features AFTER INSERT ON features BEGIN SELECT 1; END',
    'DROP TRIGGER rtree_features_geom_insert; CREATE TRIGGER rtree_features_geom_insert AFTER INSERT ON features BEGIN SELECT 1; END',
    'DROP TRIGGER gpkg_tile_matrix_zoom_level_insert; CREATE TRIGGER gpkg_tile_matrix_zoom_level_insert AFTER INSERT ON features BEGIN SELECT 1; END',
])
def test_schema_names_never_authorize_unrecognized_sql(data,tmp_path,sql):
    import shutil,sqlite3
    p=tmp_path/'catalog.gpkg';shutil.copyfile(data/'shared.gpkg',p)
    with sqlite3.connect(p) as db:db.executescript(sql)
    before=hashlib.sha256(p.read_bytes()).hexdigest()
    a=request(data);a['input']=str(p)
    with pytest.raises(backend.Refusal) as error:backend.diagnose(a)
    assert error.value.code=='FORMAT'
    assert hashlib.sha256(p.read_bytes()).hexdigest()==before


def test_standard_gdal_rtree_and_feature_count_triggers_supported(data):
    import sqlite3
    with sqlite3.connect(data/'shared.gpkg') as db:
        assert db.execute("SELECT sql FROM sqlite_schema WHERE name='rtree_features_geom'").fetchone()[0].endswith('USING rtree(id, minx, maxx, miny, maxy)')
        assert len(db.execute("SELECT name FROM sqlite_schema WHERE type='trigger'").fetchall())==19
    backend.preflight(str(data/'shared.gpkg'))
    assert backend.diagnose(request(data,name='shared.gpkg'))['validationStatus']=='passed'


def test_stock_qgis_export_retains_canonical_artifacts(tmp_path):
    import subprocess,os
    # QGIS shutdown deregisters GDAL drivers process-wide; isolate that lifecycle.
    code = """
from qgis.core import QgsApplication,QgsVectorLayer,QgsVectorFileWriter,QgsFeature,QgsGeometry,QgsProject
import sys
app=QgsApplication([],False);app.initQgis()
try:
    layer=QgsVectorLayer('Polygon?crs=EPSG:32654','features','memory')
    feature=QgsFeature();feature.setGeometry(QgsGeometry.fromWkt('POLYGON((0 0,1 0,1 1,0 1,0 0))'))
    assert layer.dataProvider().addFeatures([feature])[0]
    options=QgsVectorFileWriter.SaveVectorOptions();options.driverName='GPKG';options.layerName='features'
    assert QgsVectorFileWriter.writeAsVectorFormatV3(layer,sys.argv[1],QgsProject.instance().transformContext(),options)[0]==QgsVectorFileWriter.NoError
finally:app.exitQgis()
"""
    path=tmp_path/'qgis-stock.gpkg'
    subprocess.run([sys.executable,'-I','-B','-c',code,str(path)],check=True,timeout=30,env={**os.environ,'QT_QPA_PLATFORM':'offscreen'})
    backend.preflight(str(path))
    assert backend.diagnose(request(tmp_path,name='qgis-stock.gpkg'))['validationStatus']=='passed'


def test_unindexed_stock_layer_with_renamed_geometry_and_fid(tmp_path):
    from osgeo import ogr,osr
    srs=osr.SpatialReference();srs.ImportFromEPSG(32654)
    ds=ogr.GetDriverByName('GPKG').CreateDataSource(str(tmp_path/'plain.gpkg'))
    layer=ds.CreateLayer('parcels',srs,ogr.wkbPolygon,options=['SPATIAL_INDEX=NO','GEOMETRY_NAME=shape','FID=parcel_id'])
    f=ogr.Feature(layer.GetLayerDefn());f.SetGeometry(ogr.CreateGeometryFromWkt('POLYGON((0 0,1 0,1 1,0 1,0 0))'))
    assert layer.CreateFeature(f)==0
    layer=ds=None
    assert backend.diagnose(request(tmp_path,name='plain.gpkg',layer='parcels'))['validationStatus']=='passed'

@pytest.mark.parametrize('sql', [
    'CREATE INDEX audit ON features(fid)',
    'DROP TABLE features; CREATE VIRTUAL TABLE features USING fts5(geom)',
    'DROP TABLE rtree_features_geom',
    "PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql=replace(sql, '\"geom\" POLYGON)', '\"geom\" POLYGON CHECK (1))') WHERE name='features'; PRAGMA writable_schema=OFF",
])
def test_supported_profile_rejects_custom_ddl_and_incomplete_indexes(data,tmp_path,sql):
    import shutil,sqlite3
    p=tmp_path/'catalog.gpkg';shutil.copyfile(data/'shared.gpkg',p)
    with sqlite3.connect(p) as db:db.executescript(sql)
    with pytest.raises(backend.Refusal) as error:backend.preflight(str(p))
    assert error.value.code=='FORMAT'


def test_index_excludes_disjoint_envelopes_and_enforces_combined_limit(data):
    args = request(data, name='gap.gpkg', rules=('must_not_overlap',), domain=True, maxFeatures=100000)
    assert backend.diagnose(args)['execution']['checkedPairs'] == 0
    args['maxFileBytes'] = Path(args['input']).stat().st_size
    with pytest.raises(backend.Refusal, match='byte budget'):
        backend.diagnose(args)
    args['maxFeatures'] += 1
    with pytest.raises(backend.Refusal, match='execution budget'):
        backend.diagnose(args)
