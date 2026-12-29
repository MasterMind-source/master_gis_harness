"""Professional QC via fresh processes and independent analytic/native readback oracles."""
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import runpy
import subprocess
import sys
import pytest
from osgeo import ogr

ogr.UseExceptions()
HERE = Path(__file__).parent
BACKEND = HERE.parent / 'src/backend.py'
RUNNER = HERE.parent.parent / 'sandbox-runner/host/runner.py'
spec = importlib.util.spec_from_file_location('geometry_fixture', HERE / 'fixture.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


@pytest.fixture
def workspace(tmp_path):
    fixture.fixtures(tmp_path)
    return tmp_path


def request(root, operation='measure', name='polygon', **params):
    q = dict(input=str(root / (name + '.gpkg')), layer='features', output=str(root / 'result.gpkg'), mode='process', operation=operation,
             outputLimit=16777216, maxFeatures=1000, maxFields=128,
             maxVertices=100000, maxTotalVertices=200000, maxMemoryBytes=2147483648, timeoutMs=30000)
    if operation == 'measure':
        q.update(measures=['area', 'length'], measurementMode='planar_projected', unit='metre', includePerFeature=True)
    elif operation == 'simplify':
        q.update(tolerance=.2, unit='metre', preserveTopology=True)
    elif operation == 'repair':
        q.update(method='make_valid', onTypeChange='preserve_multi')
    elif operation == 'buffer':
        q.update(distance_m=2)
    q.update(params)
    return q


def invoke(q):
    return subprocess.run([sys.executable, '-I', '-B', str(BACKEND)], input=json.dumps(q), text=True,
                          capture_output=True, timeout=40,
                          env=dict(os.environ, QT_QPA_PLATFORM='offscreen', PROJ_NETWORK='OFF'))


def run(q, ok=True):
    p = invoke(q)
    try:
        result = json.loads(p.stdout)
    except Exception:
        pytest.fail(f'Backend did not return JSON: status={p.returncode} stdout={p.stdout!r} stderr={p.stderr!r}')
    assert (p.returncode == 0) == ok, (result, p.stderr)
    assert bool(result.get('success')) == ok, result
    return result


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def compare_attributes(root, name):
    a = ogr.Open(str(root / (name + '.gpkg')))
    b = ogr.Open(str(root / 'result.gpkg'))
    for fa, fb in zip(a.GetLayer(0), b.GetLayer(0), strict=True):
        assert fa.GetFID() == fb.GetFID()
        assert all(fa.GetField(i) == fb.GetField(i) and fa.IsFieldNull(i) == fb.IsFieldNull(i) for i in range(fa.GetFieldCount()))


@pytest.mark.parametrize('name,measures,expected', [
    ('polygon', ['area', 'length'], {'area_m2': 116., 'perimeter_m': 72.}),
    ('line', ['length'], {'length_m': 8.}),
    ('multiline', ['length'], {'length_m': 13.}),
    ('multipolygon', ['area', 'length'], {'area_m2': 64., 'perimeter_m': 40.}),
])
def test_analytic_measurement(workspace, name, measures, expected):
    source = workspace / (name + '.gpkg'); before = digest(source)
    q = request(workspace, name=name, measures=measures)
    receipt = run(q)
    assert receipt['report']['totals'] == expected
    assert receipt['report']['skipped'] == 0
    assert receipt['qc']['attributesPreserved'] and receipt['qc']['readbackPassed']
    compare_attributes(workspace, name)
    assert digest(source) == before
    q['mode'] = 'qc'; assert run(q)['qc']['operationPassed']


@pytest.mark.parametrize('name', ['point', 'multipoint', 'line', 'multiline', 'polygon', 'multipolygon'])
def test_valid_repair_all_families_and_exact_attributes(workspace, name):
    q = request(workspace, 'repair', name)
    r = run(q)
    assert r['report']['repaired'] == 0
    assert r['report']['validAfter'] == r['input']['count']
    compare_attributes(workspace, name)
    a, b = ogr.Open(q['input']), ogr.Open(q['output'])
    for fa, fb in zip(a.GetLayer(0), b.GetLayer(0)):
        ga, gb = fa.GetGeometryRef(), fb.GetGeometryRef()
        if ga.GetGeometryType() != gb.GetGeometryType():
            ga = ga.Clone(); multi = ogr.Geometry(gb.GetGeometryType()); multi.AddGeometry(ga); ga = multi
        assert ga.Equals(gb)


MULTIPART_CASES = [
    (ogr.wkbPolygon, ogr.wkbMultiPolygon,
     'POLYGON ((0 0,4 0,4 4,0 4,0 0))',
     'MULTIPOLYGON (((6 0,7 0,7 1,6 1,6 0)),((8 0,9 0,9 1,8 1,8 0)))'),
    (ogr.wkbLineString, ogr.wkbMultiLineString, 'LINESTRING (0 0,2 2)',
     'MULTILINESTRING ((6 0,7 1),(8 0,9 1))'),
    (ogr.wkbPoint, ogr.wkbMultiPoint, 'POINT (1 2)', 'MULTIPOINT ((6 0),(8 0))'),
]


@pytest.mark.parametrize('single,multi,single_wkt,multi_wkt', MULTIPART_CASES)
@pytest.mark.parametrize('multi_first', [False, True])
def test_generic_repair_promotes_one_family_and_independently_checks_result(tmp_path, single, multi, single_wkt, multi_wkt, multi_first):
    pairs = [(single, single_wkt), (multi, multi_wkt)]
    if multi_first:
        pairs.reverse()
    fixture.make(tmp_path, 'generic', [wkt for _, wkt in pairs], declared=ogr.wkbUnknown,
                 epsg=4326 if multi_first else 32631, attrs=['café', '東京'])
    q = request(tmp_path, 'repair', 'generic')
    source_digest = digest(Path(q['input']))
    processed = run(q)
    output_digest = digest(Path(q['output']))
    qc = run(dict(q, mode='qc'))
    assert digest(Path(q['input'])) == source_digest
    assert digest(Path(q['output'])) == output_digest
    assert qc == processed
    assert qc['qc']['operationPassed'] and qc['qc']['attributesPreserved']
    assert qc['report']['repaired'] == 0 and qc['report']['changed'] == 1
    assert qc['report']['validAfter'] == 2
    assert qc['output']['geometryType'] == ogr.GeometryTypeToName(multi)
    assert [(row['fid'], row['beforeType'], row['afterType'], row['changed'])
            for row in qc['report']['perFeature']] == [
        (10 + i * 7, ogr.GeometryTypeToName(typ), ogr.GeometryTypeToName(multi), typ == single)
        for i, (typ, _) in enumerate(pairs)
    ]
    compare_attributes(tmp_path, 'generic')
    with ogr.Open(q['input']) as source, ogr.Open(q['output']) as output:
        a, b = source.GetLayer(0), output.GetLayer(0)
        assert a.GetGeomType() == ogr.wkbUnknown and b.GetGeomType() == multi
        assert a.GetSpatialRef().IsSame(b.GetSpatialRef())
        for feature, (typ, wkt) in zip(b, pairs, strict=True):
            geometry = feature.GetGeometryRef()
            expected = ogr.CreateGeometryFromWkt(wkt)
            if typ == single:
                geometry = geometry.GetGeometryRef(0)
            assert feature.GetGeometryRef().GetGeometryType() == multi and geometry.Equals(expected)
        a, b, feature, geometry = None, None, None, None

    with ogr.Open(q['output'], 1) as output:
        layer = output.GetLayer(0)
        first, second = layer.GetFeature(10), layer.GetFeature(17)
        second.SetGeometry(first.GetGeometryRef())
        layer.SetFeature(second)
        layer, first, second = None, None, None
    assert run(dict(q, mode='qc'), False)['error']['code'] == 'QC_FAILED'


def test_repair_qc_requires_concrete_output_layer_type(tmp_path):
    _, multi_type, _, multi = MULTIPART_CASES[0]
    fixture.make(tmp_path, 'generic', [multi], declared=ogr.wkbUnknown)
    fixture.make(tmp_path, 'result', [multi], declared=ogr.wkbUnknown)
    q = request(tmp_path, 'repair', 'generic', mode='qc')
    before = digest(Path(q['output']))
    assert run(q, False)['error']['code'] == 'QC_FAILED'
    assert digest(Path(q['output'])) == before
    fixture.make(tmp_path, 'concrete', [multi], declared=multi_type)
    assert run(dict(q, output=str(tmp_path / 'concrete.gpkg')))['qc']['operationPassed']


def assert_closed_refusal(q, code, reason, expected, actual, ordinal=None):
    child = invoke(q)
    diagnostic = dict(code=code, phase='preflight', reason=reason, fieldRole='geometry',
                      expected=expected, actual=actual)
    if ordinal is not None:
        diagnostic['featureOrdinal'] = ordinal
    assert child.returncode == 1 and child.stderr == ''
    assert json.loads(child.stdout) == {'error': diagnostic}
    return child.stdout.encode('utf-8'), diagnostic


@pytest.mark.parametrize('mode', ['process', 'qc'])
@pytest.mark.parametrize('operation', ['measure', 'simplify', 'buffer', 'repair'])
def test_generic_homogeneous_layer_requires_preserve_multi(tmp_path, mode, operation):
    _, _, single, multi = MULTIPART_CASES[0]
    fixture.make(tmp_path, 'generic', [single, multi], declared=ogr.wkbUnknown)
    params = {'onTypeChange': 'reject'} if operation == 'repair' else {}
    q = request(tmp_path, operation, 'generic', mode=mode, **params)
    assert_closed_refusal(q, 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'Polygon', 'Geometry')
    assert not Path(q['output']).exists()


@pytest.mark.parametrize('mode', ['process', 'qc'])
@pytest.mark.parametrize('declared,expected,ordinal', [
    (ogr.wkbUnknown, 'Polygon', 2),
    (ogr.wkbGeometryCollection, 'Geometry', None),
    (ogr.wkbPolygon, 'Polygon', 2),
])
def test_repair_rejects_geometry_collection(tmp_path, mode, declared, expected, ordinal):
    polygon = MULTIPART_CASES[0][2]
    collection = 'GEOMETRYCOLLECTION (POINT (987654321 42))'
    wkts = [collection] if ordinal is None else [polygon, collection]
    fixture.make(tmp_path, 'private-collection', wkts, declared=declared, attrs=['private-attribute'])
    q = request(tmp_path, 'repair', 'private-collection', mode=mode)
    assert_closed_refusal(q, 'HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', expected, 'GeometryCollection', ordinal)
    assert not Path(q['output']).exists()


@pytest.mark.parametrize('mode', ['process', 'qc'])
def test_repair_rejects_mixed_families(workspace, mode):
    q = request(workspace, 'repair', 'mixed', mode=mode)
    assert_closed_refusal(q, 'HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES', 'Polygon', 'LineString', 2)
    assert not Path(q['output']).exists()


def test_worker_diagnostic_is_accepted_by_sandbox_runner(workspace, monkeypatch):
    # S2a and S3a can be staged in separate worktrees.
    runner = Path(os.environ.get('GIS_SANDBOX_RUNNER_HOST', RUNNER))
    monkeypatch.syspath_prepend(str(runner.parent))
    parse = runpy.run_path(str(runner)).get('parse_worker_diagnostic')
    if parse is None:
        pytest.skip('S2a sandbox runner parser is absent in this checkout')
    stdout, diagnostic = assert_closed_refusal(request(workspace, 'repair', 'mixed'),
                                              'HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES', 'Polygon', 'LineString', 2)
    assert parse(stdout) == diagnostic
    assert parse(json.dumps({'error': {**diagnostic, 'message': '/private/path'}}).encode()) is None
    fixture.make(workspace, 'collection', ['GEOMETRYCOLLECTION (POINT (1 2))'])
    stdout, diagnostic = assert_closed_refusal(request(workspace, 'repair', 'collection', mode='qc'),
                                              'HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', 'Geometry', 'GeometryCollection')
    assert parse(stdout) == diagnostic


def test_meaningful_invalid_bowtie_and_explicit_type_policy(workspace):
    q = request(workspace, 'repair', 'bowtie', onTypeChange='reject')
    assert run(q, False)['error']['code'] == 'UNSUPPORTED_GEOMETRY'
    assert not Path(q['output']).exists()
    q['onTypeChange'] = 'preserve_multi'
    r = run(q)
    assert r['report']['repaired'] == 1 and r['report']['validBefore'] == 1
    assert r['output']['geometryType'] == 'Multi Polygon'
    assert r['report']['perFeature'][0]['beforeValid'] is False
    ds = ogr.Open(q['output']); layer = ds.GetLayer(0)
    bowtie = layer.GetFeature(10)
    g = bowtie.GetGeometryRef()
    assert g.GetArea() == 8 and g.GetGeometryCount() == 2 and g.IsValid()
    # Independent truth: the crossing square consists of two triangles with base=4 and height=2.
    assert sorted(g.GetGeometryRef(i).GetArea() for i in range(2)) == [4, 4]
    compare_attributes(workspace, 'bowtie')
    q['mode'] = 'qc'; run(q)


@pytest.mark.parametrize('preserve', [True, False])
@pytest.mark.parametrize('name', ['wiggle', 'polygon', 'multipolygon', 'multiline'])
def test_simplify_native_oracle_and_tolerance(workspace, preserve, name):
    q = request(workspace, 'simplify', name, preserveTopology=preserve)
    r = run(q)
    assert all(x['afterVertices'] <= x['beforeVertices'] for x in r['report']['perFeature'])
    compare_attributes(workspace, name)
    a, b = ogr.Open(q['input']), ogr.Open(q['output'])
    if name == 'wiggle':
        f = b.GetLayer(0).GetNextFeature()
        assert f.GetGeometryRef().ExportToWkt() == 'LINESTRING (0 0,4 0)'
        assert r['report']['perFeature'][0]['beforeVertices'] == 5
        assert r['report']['perFeature'][0]['afterVertices'] == 2
    for fa, fb in zip(a.GetLayer(0), b.GetLayer(0)):
        oracle = fa.GetGeometryRef().SimplifyPreserveTopology(.2) if preserve else fa.GetGeometryRef().Simplify(.2)
        assert oracle.Equals(fb.GetGeometryRef())
    q['mode'] = 'qc'; run(q)


@pytest.mark.parametrize('name,code,reason', [
    ('geographic', 'CRS_GEOGRAPHIC_UNSUPPORTED', 'UNSUPPORTED'),
    ('feet', 'UNSUPPORTED_CRS', 'UNSUPPORTED'),
    ('missingcrs', 'CRS_MISSING', 'MISSING'),
    ('point', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'),
    ('z', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'),
    ('m', 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'),
    ('null', 'INVALID_GEOMETRY', 'NULL_GEOMETRY'),
    ('empty', 'INVALID_GEOMETRY', 'EMPTY_GEOMETRY'),
    ('mixed', 'HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES'),
    ('nan', 'INVALID_GEOMETRY', 'INVALID'),
    ('bowtie', 'INVALID_GEOMETRY', 'INVALID'),
    ('emptylayer', 'INVALID_LAYER', 'EMPTY'),
])
def test_refuse_uncertain_crs_type_dimension_validity(workspace, name, code, reason):
    before = digest(workspace / (name + '.gpkg'))
    for operation in ['measure', 'simplify']:
        q = request(workspace, operation, name)
        if operation == 'measure':
            q['measures'] = ['length']
        diagnostic = run(q, False)['error']
        assert (diagnostic['code'], diagnostic['phase'], diagnostic['reason']) == (code, 'preflight', reason)
        assert 'message' not in diagnostic
        assert not Path(q['output']).exists()
    assert digest(workspace / (name + '.gpkg')) == before


@pytest.mark.parametrize('name', ['collapse', 'collectionrepair'])
def test_repair_does_not_drop_collections_or_dimensional_collapses(workspace, name):
    q = request(workspace, 'repair', name)
    assert run(q, False)['error']['code'] == 'UNSUPPORTED_GEOMETRY'
    assert not Path(q['output']).exists()


@pytest.mark.parametrize('value', [0, -1, float('inf'), float('nan'), True, '1', None])
def test_tolerance_is_finite_positive_number(workspace, value):
    assert run(request(workspace, 'simplify', 'wiggle', tolerance=value), False)['error'] == {
        'code': 'INVALID_INPUT', 'phase': 'preflight', 'reason': 'INVALID',
    }


def test_fresh_qc_rejects_corrupted_attributes_measurements_geometry_and_count(workspace):
    q = request(workspace)
    run(q); q['mode'] = 'qc'
    for field, value in [('label', 'tampered'), ('area_m2', 999)]:
        ds = ogr.Open(q['output'], 1); layer = ds.GetLayer(0); f = layer.GetFeature(10); original = f.GetField(field)
        f.SetField(field, value); layer.SetFeature(f); f, layer, ds = None, None, None
        assert run(q, False)['error']['code'] == 'QC_FAILED'
        ds = ogr.Open(q['output'], 1); layer = ds.GetLayer(0); f = layer.GetFeature(10); f.SetField(field, original); layer.SetFeature(f); f, layer, ds = None, None, None
    ds = ogr.Open(q['output'], 1); layer = ds.GetLayer(0); layer.DeleteFeature(10); layer, ds = None, None
    assert run(q, False)['error']['code'] == 'QC_FAILED'


def test_independent_simplify_qc_rejects_same_count_displaced_line(workspace):
    q = request(workspace, 'simplify', 'wiggle'); run(q); q['mode'] = 'qc'
    ds = ogr.Open(q['output'], 1); l = ds.GetLayer(0); f = l.GetFeature(10)
    f.SetGeometry(ogr.CreateGeometryFromWkt('LINESTRING (0 1,4 1)')); l.SetFeature(f); f, l, ds = None, None, None
    assert run(q, False)['error']['code'] == 'QC_FAILED'


def test_budgets_fields_conflicts_and_strict_parameters(workspace):
    for kwargs in [{'maxFeatures': 1}, {'maxVertices': 3}, {'maxTotalVertices': 6}, {'maxFields': 6}]:
        assert run(request(workspace, **kwargs), False)['error']['code'] == 'RESOURCE_LIMIT'
        assert not (workspace / 'result.gpkg').exists()
    assert run(request(workspace, unexpected=1), False)['error']['code'] == 'SCHEMA_INVALID'
    assert run(request(workspace, name='line', measures=['area']), False)['error']['code'] == 'UNSUPPORTED_GEOMETRY'
    assert run(request(workspace, measures=['area', 'area']), False)['error']['code'] == 'INVALID_INPUT'
    assert run(request(workspace, 'repair', method='buffer0'), False)['error']['code'] == 'INVALID_INPUT'
    run(request(workspace)); before = digest(workspace / 'result.gpkg')
    assert run(request(workspace), False)['error'] == {
        'code': 'EXPORT_FAILED', 'phase': 'export', 'reason': 'CONFLICT', 'fieldRole': 'output',
    }
    assert digest(workspace / 'result.gpkg') == before


def polygon_formula(g):
    area = perimeter = 0.
    polygons = [g.GetGeometryRef(i) for i in range(g.GetGeometryCount())] if g.GetGeometryType() == ogr.wkbMultiPolygon else [g]
    for p in polygons:
        for i in range(p.GetGeometryCount()):
            points = p.GetGeometryRef(i).GetPoints()
            # Shift origin to suppress cancellation in the independent shoelace oracle.
            ox, oy = points[0][:2]; xy = [(x-ox, y-oy) for x, y, *_ in points]
            ring_area = abs(math.fsum(x1*y2-x2*y1 for (x1,y1),(x2,y2) in zip(xy,xy[1:]))) / 2
            area += ring_area if i == 0 else -ring_area
            perimeter += math.fsum(math.hypot(x2-x1, y2-y1) for (x1,y1),(x2,y2) in zip(xy,xy[1:]))
    return area, perimeter


def test_measure_utm_polygon_and_reject_changed_area(workspace):
    fixture.make(workspace, 'utm', [
        'POLYGON ((583299.59 4506698.758, 583311.61 4506700.502, 583310.107 4506720.787, '
        '583301.41 4506720.744, 583299.59 4506698.758))',
    ], epsg=26918)
    source = ogr.Open(str(workspace / 'utm.gpkg'))
    feature = source.GetLayer(0).GetNextFeature()
    expected, _ = polygon_formula(feature.GetGeometryRef())
    q = request(workspace, name='utm')
    assert run(q)['report']['totals']['area_m2'] == pytest.approx(expected, abs=1e-8, rel=0)

    output = ogr.Open(q['output'], 1)
    layer = output.GetLayer(0)
    measured = layer.GetNextFeature()
    measured.SetField('area_m2', measured.GetField('area_m2') + 0.00001)
    assert layer.SetFeature(measured) == 0
    measured, layer, output = None, None, None
    assert run(dict(q, mode='qc'), False)['error']['code'] == 'QC_FAILED'


def test_public_natural_earth_all_three_operations_independent_properties(workspace):
    source = workspace / 'luxembourg.gpkg'; before = digest(source)
    dataset_sources = json.loads((HERE / 'data/sources.json').read_text())
    assert digest(HERE / 'data/D2-luxembourg.geojson') == dataset_sources['files']['D2-luxembourg.geojson']['sha256']
    ds = ogr.Open(str(source)); f = ds.GetLayer(0).GetNextFeature(); area, perimeter = polygon_formula(f.GetGeometryRef())
    assert 2e9 < area < 3e9 and 2e5 < perimeter < 5e5
    r = run(request(workspace, name='luxembourg'))
    assert math.isclose(r['report']['totals']['area_m2'], area, rel_tol=1e-12)
    assert math.isclose(r['report']['totals']['perimeter_m'], perimeter, rel_tol=1e-12)
    (workspace / 'result.gpkg').unlink()
    r = run(request(workspace, 'simplify', 'luxembourg', tolerance=1000))
    assert r['report']['perFeature'][0]['afterVertices'] < r['report']['perFeature'][0]['beforeVertices']
    (workspace / 'result.gpkg').unlink()
    r = run(request(workspace, 'repair', 'luxembourg'))
    assert r['report']['repaired'] == 0
    assert digest(source) == before
    evidence = os.environ.get('GIS_TASK_OUTPUT')
    if evidence:
        (Path(evidence) / 'professional-real-data.json').write_text(json.dumps({'sourceSha256': before, 'analyticAreaM2': area, 'analyticPerimeterM': perimeter, 'attribution': dataset_sources['D2'], 'repair': r}, indent=2)+'\n')


def test_measure_rows_omission_retains_fields_and_units(workspace):
    q = request(workspace, includePerFeature=False)
    r = run(q)
    assert r['report']['returned'] == 0 and r['report']['perFeature'] == []
    assert r['report']['totals'] == {'area_m2': 116., 'perimeter_m': 72.}
    ds = ogr.Open(q['output']); f = ds.GetLayer(0).GetFeature(10)
    assert f.GetField('area_m2') == 60 and f.GetField('perimeter_m') == 32
    assert r['report']['units'] == {'area_m2': 'square metre', 'perimeter_m': 'metre'}


def test_hole_and_multipart_topology_preserved_by_simplifier(workspace):
    fixture.make(workspace, 'holes', ['POLYGON ((0 0,5 0,10 0,10 10,0 10,0 0),(2 2,2 3,2 4,4 4,4 2,2 2))'])
    q = request(workspace, 'simplify', 'holes', tolerance=.1)
    r = run(q)
    assert r['report']['perFeature'][0]['afterVertices'] < r['report']['perFeature'][0]['beforeVertices']
    ds = ogr.Open(q['output']); f = ds.GetLayer(0).GetNextFeature(); g = f.GetGeometryRef()
    assert g.GetGeometryCount() == 2 and g.GetArea() == 96
    assert r['report']['certifiedDeviationUpperBoundMetres'] == .1


def test_measure_field_collision_empty_units_and_repair_geographic_policy(workspace):
    ds = ogr.Open(str(workspace / 'polygon.gpkg'), 1); layer = ds.GetLayer(0)
    layer.CreateField(ogr.FieldDefn('Area_M2', ogr.OFTString)); layer, ds = None, None
    assert run(request(workspace), False)['error']['code'] == 'FIELD_CONFLICT'
    q = request(workspace, 'repair', 'geographic')
    r = run(q)
    assert r['input']['coordinateUnit'] == 'degree'
    assert r['report']['totals'] == {} and r['report']['units'] == {}
    assert not r['report']['repaired']


def test_fresh_repair_qc_rejects_valid_but_changed_geometry(workspace):
    q = request(workspace, 'repair', 'bowtie'); run(q); q['mode'] = 'qc'
    ds = ogr.Open(q['output'], 1); layer = ds.GetLayer(0); f = layer.GetFeature(10)
    f.SetGeometry(ogr.CreateGeometryFromWkt('MULTIPOLYGON (((0 0,2 0,2 2,0 2,0 0)))'))
    layer.SetFeature(f); f, layer, ds = None, None, None
    assert run(q, False)['error']['code'] == 'QC_FAILED'


def test_unsafe_json_feature_identity_is_refused_without_fid_rounding(workspace):
    ds = ogr.Open(str(workspace / 'line.gpkg'), 1); layer = ds.GetLayer(0); f = layer.GetFeature(10)
    f.SetFID(9007199254740993); layer.CreateFeature(f); f, layer, ds = None, None, None
    assert run(request(workspace, name='line', measures=['length']), False)['error']['code'] == 'INVALID_INPUT'
    assert not (workspace / 'result.gpkg').exists()
