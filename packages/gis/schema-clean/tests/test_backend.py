"""Real GDAL/OGR tests of exact schemas, lossless mapping, and independent QC."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import pytest
from fixture import fixture
from osgeo import ogr
spec=importlib.util.spec_from_file_location('schema_backend',Path(__file__).parents[1]/'src/backend.py')
b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
@pytest.fixture
def q(tmp_path):
    src=fixture(tmp_path)
    return dict(input=str(src),layer='features',maxFields=32,maxFeatures=1000,maxOutputBytes=16777216,mode='clean',output=str(tmp_path/'output.gpkg'),identityChannel=str(tmp_path/'identity.json'),fieldMap=[dict(source='label',target='text',type='string',nullable=True),dict(source='number',target='number',type='integer',nullable=False)],valueRules=[],onInvalid='fail')
def test_validation_findings_and_source_hash(q):
    before=hashlib.sha256(Path(q['input']).read_bytes()).hexdigest()
    q['schema']=dict(geometryType='Point',crs='EPSG:4326',requiredFields=[dict(name='number',type='integer',nullable=False)],valueRules=[dict(field='number',kind='range',min=1,max=3)])
    result=b.validate(q);assert result['validationStatus']=='passed';assert result['schemaReport']['checkedFeatures']==3
    q['schema']=dict(geometryType='Polygon',crs='EPSG:3857',requiredFields=[dict(name='label',type='real',nullable=False),dict(name='absent',type='string')],valueRules=[dict(field='label',kind='not_null')])
    result=b.validate(q);assert result['validationStatus']=='failed';assert len(result['schemaReport']['fieldFindings'])==4;assert result['schemaReport']['ruleCounts'][0]['failed']==1
    assert hashlib.sha256(Path(q['input']).read_bytes()).hexdigest()==before
@pytest.mark.parametrize('schema',[
 {'pattern':'(a+)+$'}, {'valueRules':[{'field':'number','kind':'range','min':4,'max':1}]},
 {'valueRules':[{'field':'number','kind':'range','min':float('inf')}]},
 {'valueRules':[{'field':'number','kind':'allowed_values','allowed':[]}]},
 {'valueRules':[{'field':'number','kind':'allowed_values','allowed':['bad']}]},
 {'valueRules':[{'field':'missing','kind':'not_null'}]},
 {'valueRules':[{'field':'number','kind':'not_null'},{'field':'number','kind':'range','min':0}]},
 {'valueRules':[{'field':'number','kind':'pattern','pattern':'a'}]},
 {'valueRules':[{'field':'number','kind':'not_null','min':0}]},
 {'requiredFields':[{'name':'number','type':'object'}]},
 {'requiredFields':[{'name':'number','type':'integer','nullable':'yes'}]},
 {'crs':'EPSG:4326; DROP TABLE features'}, {'geometryType':'GeometryCollection'},
])
def test_invalid_schema_is_refused(q,schema):
    q['schema']=schema
    with pytest.raises(b.Refusal):b.validate(q)
@pytest.mark.parametrize('value,typ,expected', [('12','integer',12),(1.0,'integer',1),('1.25','real',1.25),('true','boolean',True),(0,'boolean',False),('2024-02-29','date','2024-02-29'),(None,'integer',None)])
def test_lossless_types(value,typ,expected):assert b.convert(value,typ)==expected
@pytest.mark.parametrize('value,typ',[(1.2,'integer'),('001','integer'),(True,'integer'),('yes','boolean'),(2,'boolean'),('2023-02-29','date'),(2**63,'integer'),(2**53+1,'real'),('1e309','real'),(float('nan'),'real')])
def test_lossy_types_refused(value,typ):
    with pytest.raises(b.Refusal):b.convert(value,typ)
def test_ordered_rules_and_reopened_values(q):
    q['valueRules']=[dict(field='text',operation='trim',trim=True),dict(field='text',operation='change_case',caseMode='lower'),dict(field='text',operation='replace_value',**{'from':'a','to':'alpha'}),dict(field='text',operation='map_null',nullTokens=['na'])]
    r=b.clean(q);assert r['qc']['readbackPassed'];assert r['report']['nullified']==1
    ds=ogr.Open(q['output']);l=ds.GetLayerByName('cleaned');assert [f.GetField('text') for f in l]==['alpha',None,None]
    assert [r['order'] for r in r['report']['rules']]==[0,1,2,3]
    q['mode']='qc';assert b.clean(q)['qc']['geometryPreserved']
def test_qc_rejects_tampered_attribute(q):
    b.clean(q);ds=ogr.Open(q['output'],1);l=ds.GetLayerByName('cleaned');f=l.GetNextFeature();f.SetField('text','tamper');l.SetFeature(f);f=None;l=None;ds=None
    q['mode']='qc'
    with pytest.raises(b.Refusal,match='Readback'):b.clean(q)
@pytest.mark.parametrize('budget,value',[('maxFields',1),('maxFeatures',2)])
def test_budget_failures(q,budget,value):
    q[budget]=value
    with pytest.raises(b.Refusal) as err:b.clean(q)
    assert err.value.code=='LIMIT';assert not Path(q['output']).exists()
def test_quarantine_keeps_original_all_fields_and_geometry(q):
    q.update(fieldMap=[dict(source='numeric',target='converted',type='integer',nullable=False)],onInvalid='quarantine')
    r=b.clean(q);assert r['report']['quarantined']==1;assert r['report']['converted']==2
    ds=ogr.Open(q['output']);l=ds.GetLayerByName('quarantine');f=l.GetNextFeature();assert f.GetFID()==2;assert f.GetField('numeric')=='bad';assert f.GetField('label')=='NA';assert f.GetGeometryRef().ExportToWkt()=='POINT (141 35)'
@pytest.mark.parametrize('edit',[
 {'onInvalid':'drop'}, {'fieldMap':[]}, {'fieldMap':[dict(source='missing',target='x',type='string',nullable=True)]},
 {'fieldMap':[dict(source='label',target='fid',type='string',nullable=True)]},
 {'valueRules':[dict(field='text',operation='trim',trim=False)]},
 {'valueRules':[dict(field='text',operation='trim',trim=True,extra=True)]},
 {'valueRules':[dict(field='text',operation='change_case',caseMode='title')]},
 {'valueRules':[dict(field='text',operation='map_null',nullTokens=[])]},
 {'valueRules':[dict(field='text',operation='replace_value',**{'from':float('nan'),'to':'x'})]},
 {'valueRules':[dict(field='text',operation='eval',code='pass')]},
 {'outputLayer':'quarantine'},
])
def test_invalid_cleaning_plan_has_no_output(q,edit):
    q.update(copy.deepcopy(edit))
    with pytest.raises(b.Refusal):b.clean(q)
    assert not Path(q['output']).exists()
def test_missing_crs_and_null_geometry(q):
    ds=ogr.Open(q['input'],1);ds.ExecuteSQL('UPDATE gpkg_geometry_columns SET srs_id=999999');ds.ExecuteSQL('UPDATE gpkg_contents SET srs_id=999999');ds=None
    q['schema']={}
    with pytest.raises(b.Refusal):b.validate(q)
def test_empty_and_z_geometry_reported(q):
    ds=ogr.Open(q['input'],1);l=ds.GetLayerByName('features');f=l.GetNextFeature();f.SetGeometry(None);l.SetFeature(f);f=None;l=None;ds=None
    q['schema']={};r=b.validate(q);assert r['validationStatus']=='failed';assert r['schemaReport']['geometryFindings']
@pytest.fixture
def parse_worker(monkeypatch):
    runner = Path(__file__).resolve().parents[2] / 'sandbox-runner/host/runner.py'
    monkeypatch.syspath_prepend(str(runner.parent))
    return runpy.run_path(str(runner))['parse_worker_diagnostic']


@pytest.mark.parametrize('case,code,reason,role', [
    ('unreadable', 'INVALID_LAYER', 'READ_FAILED', 'layer'),
    ('missing', 'FIELD_MISSING', 'MISSING', 'attribute'),
    ('reserved', 'FIELD_CONFLICT', 'RESERVED', 'attribute'),
    ('duplicate', 'FIELD_CONFLICT', 'DUPLICATE', 'attribute'),
    ('invalid-schema', 'SCHEMA_INVALID', 'INVALID_TYPE', 'geometry'),
    ('mismatch', 'SCHEMA_MISMATCH', 'TYPE_MISMATCH', 'attribute'),
    ('unknown-crs', 'UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs'),
    ('no-crs', 'CRS_MISSING', 'MISSING', 'crs'),
    ('generic', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry'),
    ('value', 'SCHEMA_MISMATCH', 'TYPE_MISMATCH', 'attribute'),
    ('null', 'INVALID_GEOMETRY', 'NULL_GEOMETRY', 'geometry'),
])
def test_cli_refusal_has_only_closed_diagnostic(q, parse_worker, case, code, reason, role):
    secret = 'private_feature_value'
    if case == 'unreadable':
        q['input'] = str(Path(q['input']).with_name('private-missing.gpkg'))
        q.update(mode='validate', schema={})
    elif case in ('missing', 'reserved', 'duplicate'):
        q['fieldMap'][0].update({
            'missing': dict(source=secret),
            'reserved': dict(target='fid'),
            'duplicate': dict(target='NUMBER'),
        }[case])
    elif case == 'invalid-schema':
        q.update(mode='validate', schema={'geometryType': secret})
    elif case == 'mismatch':
        q.update(mode='validate', schema={'valueRules': [{'field': 'number', 'kind': 'allowed_values', 'allowed': [secret]}]})
    elif case == 'unknown-crs':
        q.update(mode='validate', schema={'crs': 'EPSG:999999'})
    elif case == 'no-crs':
        with ogr.Open(q['input'], 1) as ds:
            ds.ExecuteSQL('UPDATE gpkg_geometry_columns SET srs_id=0')
            ds.ExecuteSQL('UPDATE gpkg_contents SET srs_id=0')
        q.update(mode='validate', schema={})
    elif case == 'generic':
        with ogr.Open(q['input'], 1) as ds:
            layer = ds.GetLayerByName('features')
            srs = layer.GetSpatialRef().Clone()
            ds.CreateLayer('generic', srs, ogr.wkbUnknown)
        q.update(mode='validate', schema={}, layer='generic')
    else:
        with ogr.Open(q['input'], 1) as ds:
            layer = ds.GetLayerByName('features')
            feature = layer.GetNextFeature()
            feature.SetField('label', secret)
            if case == 'null':
                feature.SetGeometry(None)
            layer.SetFeature(feature)
        if case == 'value':
            q['fieldMap'][0].update(target=secret, type='integer')
    python = os.environ.get('SCHEMA_CLEAN_BACKEND_PYTHON') or os.environ.get('GIS_BACKEND_PYTHON') or sys.executable
    backend_path = str(Path(b.__file__).resolve())
    child = subprocess.run([python, '-I', '-B', backend_path], input=json.dumps(q).encode(), capture_output=True)
    expected = dict(code=code, phase='preflight', reason=reason, fieldRole=role)
    if case in ('null', 'value'):
        expected['featureOrdinal'] = 1
    assert child.returncode == 1
    assert parse_worker(child.stdout) == expected
    for marker in (q['input'], q['output'], backend_path, secret, 'Traceback'):
        assert marker.encode() not in child.stdout + child.stderr

def test_quarantine_counts_attempts_before_later_conversion_failure(q):
    before=Path(q['input']).read_bytes()
    q.update(fieldMap=[dict(source='label',target='text',type='string',nullable=True),dict(source='numeric',target='number',type='integer',nullable=False),dict(source='day',target='day',type='date',nullable=False)],valueRules=[dict(field='text',operation='trim',trim=True),dict(field='text',operation='map_null',nullTokens=['NA']),dict(field='day',operation='replace_value',**{'from':'2024-02-29','to':'2024-02-29'})],onInvalid='quarantine')
    result=b.clean(q);r=result['report']
    assert 'quarantined' in r['counterScope']
    assert r['converted']==2 and r['quarantined']==1
    assert r['fields']['text']==dict(source='label',type='string',attempted=3,unattempted=0,passed=3,failed=0,nulls=2,changed=2,converted=2,nullified=1)
    assert r['fields']['number']['passed']==2 and r['fields']['number']['failed']==1
    assert r['fields']['day']['attempted']==2 and r['fields']['day']['unattempted']==1
    assert r['rules'][0]['changed']==1 and r['rules'][0]['passed']==3
    assert r['rules'][1]['nullified']==1 and r['nullified']==1
    assert r['rules'][2]['unattempted']==1
    for c in [*r['fields'].values(),*r['rules']]:
        assert c['attempted']==c['passed']+c['failed']
        assert c['attempted']+c['unattempted']==3
    ds=ogr.Open(q['output']);source=ogr.Open(q['input']);f=ds.GetLayerByName('quarantine').GetNextFeature();original=source.GetLayerByName('features').GetFeature(f.GetFID())
    assert f.items()==original.items() and bytes(f.GetGeometryRef().ExportToWkb())==bytes(original.GetGeometryRef().ExportToWkb())
    assert Path(q['input']).read_bytes()==before
    q['mode']='qc';assert b.clean(q)['qc']['readbackPassed']

def test_failed_rule_counts_attempts_and_skips_remaining_operations(q):
    before=Path(q['input']).read_bytes()
    q.update(fieldMap=[dict(source='label',target='text',type='string',nullable=True),dict(source='number',target='number',type='integer',nullable=False),dict(source='day',target='day',type='date',nullable=False)],valueRules=[dict(field='text',operation='trim',trim=True),dict(field='number',operation='trim',trim=True),dict(field='number',operation='replace_value',**{'from':1,'to':1}),dict(field='day',operation='trim',trim=True)],onInvalid='quarantine')
    result=b.clean(q);r=result['report']
    assert r['converted']==0 and r['quarantined']==3
    assert r['fields']['text']['passed']==3 and r['fields']['text']['changed']==1
    assert r['fields']['number']['attempted']==3 and r['fields']['number']['failed']==3
    assert r['fields']['day']['unattempted']==3
    assert r['rules'][0]['passed']==3 and r['rules'][0]['changed']==1
    assert r['rules'][1]['attempted']==3 and r['rules'][1]['failed']==3 and r['rules'][1]['passed']==0
    assert r['rules'][2]['unattempted']==3 and r['rules'][3]['unattempted']==3
    ds=ogr.Open(q['output']);source=ogr.Open(q['input']);quarantine=ds.GetLayerByName('quarantine')
    for f in source.GetLayerByName('features'):
        other=quarantine.GetNextFeature();assert other.GetFID()==f.GetFID();assert other.items()==f.items();assert bytes(other.GetGeometryRef().ExportToWkb())==bytes(f.GetGeometryRef().ExportToWkb())
    assert quarantine.GetNextFeature() is None and Path(q['input']).read_bytes()==before
    q['mode']='qc';assert b.clean(q)['qc']['readbackPassed']
