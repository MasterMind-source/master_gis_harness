"""Real QGIS predicates checked against hand-enumerated identities and OGR readback."""
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import pytest
from osgeo import ogr
from .fixture import make, fixtures

BACKEND=Path(__file__).resolve().parents[1]/'src/backend.py'
BUDGETS={'max_input_features':1000,'max_pairs':10000,'max_candidates':100000,'max_output_rows':10000,'max_bytes':16777216,'deadline_ms':30000}


def request(root,**overrides):
    base={'a':{'input':str(root/'a.gpkg'),'layer':'features'},'b':{'input':str(root/'b.gpkg'),'layer':'features'},'mode':'relation_join','predicate':'intersects','join_type':'left','b_fields':['amount'],'b_prefix':'right_','output':str(root/'result.gpkg'),'action':'relate','budgets':dict(BUDGETS),'maxFields':128}
    base.update(overrides)
    if base['mode']!='relation_join':
        for k in ('join_type','b_fields','b_prefix'):
            if k not in overrides:base.pop(k)
    return base


def run(r,ok=True):
    p=subprocess.run([sys.executable,'-I','-B',str(BACKEND)],input=json.dumps(r),text=True,capture_output=True,env=dict(os.environ,QT_QPA_PLATFORM='offscreen'),timeout=45)
    try:result=json.loads(p.stdout)
    except Exception:raise AssertionError((p.returncode,p.stdout,p.stderr))
    if ok:assert p.returncode==0,(result,p.stderr)
    else:assert p.returncode!=0,(result,p.stderr)
    return result


def read(path):
    ds=ogr.Open(str(path));layer=ds.GetLayerByName('relations')
    return [f.items() for f in layer]


def test_join_count_aggregate_and_null_groups(tmp_path):
    fixtures(tmp_path)
    receipt=run(request(tmp_path))
    rows=read(tmp_path/'result.gpkg')
    # a1 matches b1,b2; a2 matches b2; a3/a4/a5 have no geometry matches.
    assert [(r['a_fid'],r['b_fid']) for r in rows]==[(1,1),(1,2),(2,2),(3,None),(4,None),(5,None)]
    assert receipt['metrics']['pairs']==3
    assert [r['right_amount'] for r in rows]==[10,None,None,None,None,None]
    count=run(request(tmp_path,mode='relation_count',output=str(tmp_path/'count.gpkg')))
    assert [r['match_count'] for r in read(tmp_path/'count.gpkg')]==[2,1,0,0,0]
    assert count['qc']['readbackPassed']
    specs=[{'b_field':'amount','reducer':op,'output_field':op} for op in ['sum','mean','min','max']]
    run(request(tmp_path,mode='relation_aggregate',aggregates=specs,output=str(tmp_path/'aggregate.gpkg')))
    per=read(tmp_path/'aggregate.gpkg');assert per[0]['sum']==10 and per[0]['sum_valid_value_count']==1
    assert per[1]['sum'] is None and per[1]['sum_valid_value_count']==0
    run(request(tmp_path,mode='relation_aggregate',group_by=['category'],aggregates=specs,output=str(tmp_path/'group.gpkg')))
    groups=read(tmp_path/'group.gpkg');assert len(groups)==2 and groups[0]['match_count']==3 and groups[0]['sum']==10 and groups[1]['category'] is None
    d=ogr.Open(str(tmp_path/'group.gpkg'));assert d.GetLayerByName('relations').GetGeomType()==ogr.wkbNone


@pytest.mark.parametrize('predicate,awkt,bwkts,expected',[
    ('intersects','POLYGON((0 0,4 0,4 4,0 4,0 0),(1 1,1 3,3 3,3 1,1 1))',['POINT(2 2)','POINT(1 2)','POINT(0.5 0.5)'],[2,3]),
    ('contains','POLYGON((0 0,4 0,4 4,0 4,0 0))',['POINT(1 1)','POINT(0 1)','POINT(9 9)'],[1]),
    ('within','POLYGON((0 0,1 0,1 1,0 1,0 0))',['POLYGON((-1 -1,2 -1,2 2,-1 2,-1 -1))','POLYGON((2 0,3 0,3 1,2 1,2 0))'],[1]),
    ('touches','LINESTRING(0 0,2 0)',['LINESTRING(2 0,2 2)','LINESTRING(1 -1,1 1)','LINESTRING(0 1,2 1)'],[1]),
    ('overlaps','POLYGON((0 0,2 0,2 2,0 2,0 0))',['POLYGON((1 0,3 0,3 2,1 2,1 0))','POLYGON((0 0,2 0,2 2,0 2,0 0))'],[1]),
    ('crosses','LINESTRING(0 0,2 2)',['LINESTRING(0 2,2 0)','LINESTRING(2 2,3 3)'],[1]),
    ('equals','MULTIPOINT((0 0),(1 1))',['MULTIPOINT((1 1),(0 0))','MULTIPOINT((0 0),(1 1))','MULTIPOINT((0 0))'],[1,2]),
])
def test_seven_directed_predicates_holes_duplicates_multipart(tmp_path,predicate,awkt,bwkts,expected):
    def typ(wkt):return ogr.CreateGeometryFromWkt(wkt).GetGeometryType()
    make(tmp_path/'a.gpkg',[awkt],geometry=typ(awkt));make(tmp_path/'b.gpkg',bwkts,geometry=typ(bwkts[0]))
    run(request(tmp_path,predicate=predicate,join_type='inner',b_fields=[]))
    assert [r['b_fid'] for r in read(tmp_path/'result.gpkg')]==expected


@pytest.mark.parametrize('mode',['relation_join','relation_count','relation_aggregate'])
@pytest.mark.parametrize('empty_a',[True,False])
def test_zero_inputs_and_zero_matches(tmp_path,mode,empty_a):
    make(tmp_path/'a.gpkg',[] if empty_a else ['POINT(0 0)']);make(tmp_path/'b.gpkg',[])
    opts={'aggregates':[{'b_field':'amount','reducer':'sum','output_field':'total'}]} if mode=='relation_aggregate' else {}
    r=run(request(tmp_path,mode=mode,**opts));rows=read(tmp_path/'result.gpkg');assert len(rows)==(0 if empty_a else 1);assert r['metrics']['pairs']==0
    if rows and mode!='relation_join':assert rows[0]['match_count']==0


@pytest.mark.parametrize('change,code',[
    ({'mode':'bad'},'SCHEMA_INVALID'),({'mode':'relation_count','b_fields':[]},'SCHEMA_INVALID'),({'b_prefix':'a_','b_fields':['fid']},'FIELD_MISSING'),
    ({'b_prefix':'','b_fields':[]},'SCHEMA_INVALID'),({'b_fields':['amount','amount']},'FIELD_CONFLICT'),
    ({'mode':'relation_aggregate','group_by':[],'aggregates':[{'b_field':'amount','reducer':'sum','output_field':'total'}]},'SCHEMA_INVALID'),
    ({'mode':'relation_aggregate','aggregates':[{'b_field':'category','reducer':'sum','output_field':'total'}]},'SCHEMA_MISMATCH'),
    ({'mode':'relation_aggregate','aggregates':[{'b_field':'amount','reducer':'sum','output_field':'match_count'}]},'FIELD_CONFLICT'),
])
def test_strict_mode_and_fields(tmp_path,change,code):
    fixtures(tmp_path);assert run(request(tmp_path,**change),False)['error']['code']==code


@pytest.mark.parametrize('budget,value',[('max_input_features',1),('max_pairs',1),('max_candidates',1),('max_output_rows',1),('max_bytes',100),('deadline_ms',1)])
def test_incremental_limits(tmp_path,budget,value):
    fixtures(tmp_path);budgets={**BUDGETS,budget:value};assert run(request(tmp_path,budgets=budgets),False)['error']['code'] in ('RESOURCE_LIMIT','TIMEOUT')


def test_false_positive_candidate_cartesian_is_bounded(tmp_path):
    # The point is in the hole, despite every feature bounding box intersecting it.
    make(tmp_path/'a.gpkg',['POINT(2 2)']*20)
    make(tmp_path/'b.gpkg',['POLYGON((0 0,4 0,4 4,0 4,0 0),(1 1,1 3,3 3,3 1,1 1))']*20,geometry=ogr.wkbPolygon)
    r=run(request(tmp_path,budgets={**BUDGETS,'max_candidates':30}),False);assert r['error']['code']=='RESOURCE_LIMIT'


@pytest.mark.parametrize('wkt,typ',[('POINT Z(0 0 1)',ogr.wkbPoint25D),('POINT M(0 0 1)',ogr.wkbPointM),('CIRCULARSTRING(0 0,1 1,2 0)',ogr.wkbCircularString),('POLYGON((0 0,2 2,2 0,0 2,0 0))',ogr.wkbPolygon)])
def test_invalid_or_unsupported_geometry(tmp_path,wkt,typ):
    make(tmp_path/'a.gpkg',[wkt],geometry=typ);make(tmp_path/'b.gpkg',['POINT(0 0)'])
    assert run(request(tmp_path),False)['error']['code'] == ('INVALID_GEOMETRY' if typ == ogr.wkbPolygon else 'UNSUPPORTED_GEOMETRY')


def test_crs_mismatch(tmp_path):
    make(tmp_path/'a.gpkg',['POINT(0 0)']);make(tmp_path/'b.gpkg',['POINT(0 0)'],epsg=3857)
    error = run(request(tmp_path), False)['error']
    assert error == {'code': 'CRS_MISMATCH', 'phase': 'preflight', 'reason': 'MISMATCH', 'fieldRole': 'crs'}
    assert not (tmp_path/'result.gpkg').exists()


def test_preflight_diagnostic_omits_paths_and_feature_values(tmp_path, monkeypatch):
    runner = BACKEND.parents[2] / 'sandbox-runner/host/runner.py'
    monkeypatch.syspath_prepend(str(runner.parent))
    parse = runpy.run_path(str(runner))['parse_worker_diagnostic']
    make(tmp_path / 'a.gpkg', ['POINT(0 0)'])
    make(tmp_path / 'b.gpkg', ['POINT(0 0)'], [('private_join_feature\ntext', 1)])
    child = subprocess.run([sys.executable, '-I', '-B', str(BACKEND)], input=json.dumps(request(tmp_path)).encode(),
                           capture_output=True, env=dict(os.environ, QT_QPA_PLATFORM='offscreen'), timeout=45)
    assert child.returncode == 1
    assert parse(child.stdout) == dict(code='SCHEMA_MISMATCH', phase='preflight', reason='RULE_VIOLATION',
                                     fieldRole='attribute', featureOrdinal=1)
    for marker in (str(tmp_path), str(BACKEND), 'private_join_feature', 'Traceback'):
        assert marker.encode() not in child.stdout + child.stderr


def test_chinese_fields_and_values_in_metric_projected_crs(tmp_path):
    a_name = '区' * 21
    b_name = '类' * 19
    point = 'POINT(500000 3500000)'
    make(tmp_path/'a.gpkg', [point, 'POINT(500100 3500000)'], [('海淀区', 1), ('朝阳区', 2)],
         epsg=4547, names=(a_name, '编号'))
    make(tmp_path/'b.gpkg', [point], [('公共服务', 12)], epsg=4547, names=(b_name, '数量'))

    join_request = request(tmp_path, b_fields=[b_name, '数量'])
    joined = run(join_request)
    assert joined['metrics']['pairs'] == 1
    assert a_name in joined['field_mapping'] and f'right_{b_name}' in joined['field_mapping']
    assert run({**join_request, 'action': 'qc'})['qc']['readbackPassed']
    rows = read(tmp_path/'result.gpkg')
    assert [(row[a_name], row[f'right_{b_name}'], row['right_数量']) for row in rows] == [
        ('海淀区', '公共服务', 12), ('朝阳区', None, None),
    ]
    ds = ogr.Open(join_request['output'])
    srs = ds.GetLayerByName('relations').GetSpatialRef()
    assert srs.GetAuthorityCode(None) == '4547' and srs.IsProjected() and srs.GetLinearUnits() == 1

    count_path = tmp_path/'count.gpkg'
    run(request(tmp_path, mode='relation_count', output=str(count_path)))
    assert [(row[a_name], row['match_count']) for row in read(count_path)] == [('海淀区', 1), ('朝阳区', 0)]

    group_path = tmp_path/'group.gpkg'
    specs = [{'b_field': '数量', 'reducer': 'sum', 'output_field': '总量'}]
    run(request(tmp_path, mode='relation_aggregate', group_by=[a_name], aggregates=specs, output=str(group_path)))
    assert [(row[a_name], row['总量'], row['总量_valid_value_count']) for row in read(group_path)] == [
        ('海淀区', 12, 1), ('朝阳区', None, 0),
    ]


@pytest.mark.parametrize('name', ['区域 名称', '区域\n名称', '_区域', '区' * 22])
def test_invalid_source_field_identifiers(tmp_path, name):
    make(tmp_path/'a.gpkg', ['POINT(0 0)'], names=(name, 'amount'))
    make(tmp_path/'b.gpkg', ['POINT(0 0)'])
    assert run(request(tmp_path), False)['error']['code'] == 'FIELD_CONFLICT'


@pytest.mark.parametrize('side,control', [('a', '\n'), ('b', '\x85')])
def test_attribute_text_rejects_control_characters(tmp_path, side, control):
    for source in ('a', 'b'):
        label = f'区域{control}名称' if source == side else '区域名称'
        make(tmp_path/f'{source}.gpkg', ['POINT(0 0)'], [(label, 1)], names=('名称', 'amount'))
    error = run(request(tmp_path, b_fields=['名称']), False)['error']
    assert error['code'] == 'SCHEMA_MISMATCH'
    assert error['reason'] == 'RULE_VIOLATION'


def test_attribute_text_budget_counts_utf8_bytes(tmp_path):
    text = '区' * 21845 + 'a'
    make(tmp_path/'a.gpkg', ['POINT(0 0)'], [(text, 1)])
    make(tmp_path/'b.gpkg', ['POINT(0 0)'])
    run(request(tmp_path))
    assert read(tmp_path/'result.gpkg')[0]['category'] == text

    make(tmp_path/'long.gpkg', ['POINT(0 0)'], [(text + 'a', 1)])
    changed = {'input': str(tmp_path/'long.gpkg'), 'layer': 'features'}
    error = run(request(tmp_path, b=changed, output=str(tmp_path/'long-result.gpkg')), False)['error']
    assert error == dict(code='RESOURCE_LIMIT', phase='preflight', reason='LIMIT_EXCEEDED',
                         fieldRole='attribute', featureOrdinal=1)


@pytest.mark.parametrize('a_name,b_name', [('RIGHT_区域ß', '区域SS'), ('名称', '区' * 20)])
def test_prefixed_unicode_field_collision_and_byte_limit(tmp_path, a_name, b_name):
    make(tmp_path/'a.gpkg', ['POINT(0 0)'], names=(a_name, 'amount'))
    make(tmp_path/'b.gpkg', ['POINT(0 0)'], names=(b_name, 'amount'))
    assert run(request(tmp_path, b_fields=[b_name]), False)['error']['code'] == 'FIELD_CONFLICT'


def test_pair_weighted_group_and_overflow(tmp_path):
    make(tmp_path/'a.gpkg',['POINT(0 0)','POINT(0 0)']);make(tmp_path/'b.gpkg',['POINT(0 0)'],[('b',10)])
    opts={'mode':'relation_aggregate','group_by':['category'],'aggregates':[{'b_field':'amount','reducer':'sum','output_field':'total'}]}
    run(request(tmp_path,**opts));rows=read(tmp_path/'result.gpkg');assert rows[0]['total']==20 and rows[0]['total_valid_value_count']==2
    make(tmp_path/'overflow.gpkg',['POINT(0 0)','POINT(0 0)'],[('b',2**62),('b',2**62)])
    assert run(request(tmp_path,**opts,b={'input':str(tmp_path/'overflow.gpkg'),'layer':'features'},output=str(tmp_path/'overflow-out.gpkg')),False)['error']['code']=='RESOURCE_LIMIT'


def test_final_qc_detects_tampered_rows(tmp_path):
    fixtures(tmp_path);r=request(tmp_path);run(r)
    ds=ogr.Open(r['output'],1);l=ds.GetLayerByName('relations');f=l.GetNextFeature();f.SetField('right_amount',999);l.SetFeature(f);ds=None
    assert run({**r,'action':'qc'},False)['error']['code']=='QC_FAILED'


def test_case_insensitive_and_driver_reserved_output_conflicts(tmp_path):
    fixtures(tmp_path)
    # The prefix + selected B field collides with an existing A field, by case only.
    ds=ogr.Open(str(tmp_path/'a.gpkg'),1);layer=ds.GetLayerByName('features');layer.CreateField(ogr.FieldDefn('RIGHT_amount',ogr.OFTString));ds=None
    assert run(request(tmp_path),False)['error']['code']=='FIELD_CONFLICT'
    ds=ogr.Open(str(tmp_path/'a.gpkg'),1);layer=ds.GetLayerByName('features');layer.CreateField(ogr.FieldDefn('b_fid',ogr.OFTInteger64));ds=None
    assert run(request(tmp_path,b_fields=[]),False)['error']['code']=='FIELD_CONFLICT'


def test_non_simple_line_and_missing_crs_rejected(tmp_path):
    make(tmp_path/'a.gpkg',['LINESTRING(0 0,2 2,2 0,0 2)'],geometry=ogr.wkbLineString);make(tmp_path/'b.gpkg',['POINT(1 1)'])
    assert run(request(tmp_path),False)['error']['code']=='INVALID_GEOMETRY'
    make(tmp_path/'unknown.gpkg',['POINT(1 1)'])
    ds=ogr.Open(str(tmp_path/'unknown.gpkg'),1);ds.ExecuteSQL("UPDATE gpkg_contents SET srs_id=0");ds.ExecuteSQL("UPDATE gpkg_geometry_columns SET srs_id=0");ds=None
    assert run(request(tmp_path,a={'input':str(tmp_path/'unknown.gpkg'),'layer':'features'}),False)['error']['code']=='CRS_MISSING'


def test_inner_zero_matches_and_multiline_single_feature_pair(tmp_path):
    make(tmp_path/'a.gpkg',['MULTILINESTRING((0 0,1 0),(0 1,1 1))'],geometry=ogr.wkbMultiLineString)
    make(tmp_path/'b.gpkg',['MULTILINESTRING((0.5 -1,0.5 2))'],geometry=ogr.wkbMultiLineString)
    r=run(request(tmp_path,b_fields=[]));assert r['metrics']['pairs']==1 and r['metrics']['output_rows']==1
    r=run(request(tmp_path,join_type='inner',predicate='touches',output=str(tmp_path/'inner.gpkg')));assert r['metrics']['output_rows']==0


def test_independent_qc_pair_budget_stops_inside_one_a_row(tmp_path):
    make(tmp_path/'a.gpkg',['POINT(0 0)'])
    make(tmp_path/'b.gpkg',['POINT(0 0)']*20)
    r=request(tmp_path,budgets={**BUDGETS,'max_pairs':1})
    script='''import json,runpy,sys
m=runpy.run_path(sys.argv[1]); app=m['QgsApplication']([],False);app.initQgis()
try:
 w=m['Work'](json.loads(sys.argv[2]));a=w.source('a');b=w.source('b')
 try:next(w.matches(a,b,True))
 except m['Refusal'] as e:
  assert e.code=='RESOURCE_LIMIT';assert w.qc_pairs==1;assert w.qc_candidates==2 and w.candidates==0
 else:raise AssertionError('Independent QC accumulated an over-budget A row')
finally:
 del w,a,b
 app.exitQgis()
'''
    p=subprocess.run([sys.executable,'-I','-B','-c',script,str(BACKEND),json.dumps(r)],text=True,capture_output=True,env=dict(os.environ,QT_QPA_PLATFORM='offscreen'),timeout=30)
    assert p.returncode==0,(p.stdout,p.stderr)


def test_sparse_indexes_charge_each_pass_separately(tmp_path):
    points = [f'POINT({i} {i})' for i in range(20)]
    make(tmp_path/'a.gpkg', points)
    make(tmp_path/'b.gpkg', points)
    receipt = run(request(tmp_path, budgets={**BUDGETS, 'max_candidates':20}))
    metrics = receipt['metrics']
    assert metrics['pairs'] == metrics['candidate_work'] == metrics['qc_candidate_work'] == 20


@pytest.mark.parametrize('key,value', [('max_output_rows',100001), ('max_candidates',1000001),
                                        ('max_pairs',1000001), ('max_bytes',(128 << 20)+1)])
def test_hard_work_limits(tmp_path, key, value):
    fixtures(tmp_path)
    result=run(request(tmp_path,budgets={**BUDGETS,key:value}),False)
    assert result['error']['code']=='RESOURCE_LIMIT'
