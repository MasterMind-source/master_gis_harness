import hashlib
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import backend
from osgeo import gdal, ogr, osr


def stock_profile():
    path = Path(__file__).resolve().parents[2] / 'vector-topology' / 'src' / 'gpkg-schema.json'
    return json.loads(path.read_text())


def fixture(tmp_path, *, indexed=False, second_index=False):
    path = tmp_path / 'data.gpkg'
    driver = ogr.GetDriverByName('GPKG'); ds = driver.CreateDataSource(str(path))
    srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
    layer = ds.CreateLayer('records', srs=srs, geom_type=ogr.wkbPoint, options=[] if indexed else ['SPATIAL_INDEX=NO'])
    for name, kind in [('name', ogr.OFTString), ('score', ogr.OFTInteger64), ('ratio', ogr.OFTReal)]:
        layer.CreateField(ogr.FieldDefn(name, kind))
    for fid, name, score, ratio in [(3, 'c', 9223372036854775807, 3.5), (1, 'a', 2, 1.25), (2, 'b', None, None)]:
        feature = ogr.Feature(layer.GetLayerDefn()); feature.SetFID(fid); feature.SetField('name', name)
        if score is None: feature.SetFieldNull('score')
        else: feature.SetField('score', score)
        if ratio is None: feature.SetFieldNull('ratio')
        else: feature.SetField('ratio', ratio)
        point = ogr.Geometry(ogr.wkbPoint); point.AddPoint_2D(fid, 2); feature.SetGeometry(point); layer.CreateFeature(feature)
    if second_index:
        ds.CreateLayer('other_layer', srs=srs, geom_type=ogr.wkbPoint, options=['FID=object_id', 'GEOMETRY_NAME=shape'])
    ds = None
    data = path.read_bytes()
    catalog = {'version': 1, 'root': str(tmp_path), 'datasets': {'approved': {'path': 'data.gpkg', 'sha256': hashlib.sha256(data).hexdigest(), 'revision': 'rev1', 'sessionIds': ['s1'], 'layers': {'records': {'table': 'records', 'primaryKey': 'fid', 'columns': {'name': 'text', 'score': 'int64', 'ratio': 'real'}}}}}}
    return catalog, path, data


def query(tmp_path, catalog, **changes):
    request = {'datasetRef': 'approved', 'layerRef': 'records', 'columns': ['fid', 'name'] if False else ['name', 'score', 'ratio'], 'filters': [], 'limit': 10, 'output': 'rows.json'}
    request.update(changes)
    job = {'catalog': catalog, 'request': request, 'sessionId': 's1', 'callId': 'c1', 'private': str(tmp_path / 'private')}
    Path(job['private']).mkdir(exist_ok=True)
    (Path(job['private']) / 'snapshot.gpkg').unlink(missing_ok=True)
    return backend.run(job)


def test_stable_null_int64_and_source_identity(tmp_path):
    catalog, path, before = fixture(tmp_path)
    result = query(tmp_path, catalog)
    assert [row['name'] for row in result['rows']] == ['a', 'b', 'c']
    assert result['rows'][1]['ratio'] is None
    assert result['rows'][2]['score'] == '9223372036854775807'
    assert result['source']['sourceHash'] == hashlib.sha256(before).hexdigest()
    assert path.read_bytes() == before and result['truncated'] is False


@pytest.mark.parametrize('indexed', [False, True])
def test_default_gdal_rtree_support(tmp_path, indexed):
    catalog, path, before = fixture(tmp_path, indexed=indexed, second_index=True)
    profile = stock_profile()
    layers = [{'table': 'other_layer', 'geometry': 'shape', 'fid': 'object_id'}]
    if indexed:
        layers.append({'table': 'records', 'geometry': 'geom', 'fid': 'fid'})
    expected = {name.format(**layer): sql.format(**layer) for layer in layers
                for group in ('rtreeTables', 'featureTriggers') for name, sql in profile[group].items()
                if name.startswith('rtree_')}
    with closing(backend.connect(path)) as db:
        actual = dict(db.execute("SELECT name,sql FROM sqlite_schema WHERE name GLOB 'rtree_*'"))
        assert db.execute('SELECT sql FROM sqlite_schema WHERE name = ?', ('gpkg_extensions',)).fetchone() == (profile['metadataTables']['gpkg_extensions'],)
    assert actual == expected

    result = query(tmp_path, catalog, filters=[{'column': 'ratio', 'op': 'gte', 'value': 1}], limit=1)
    assert result['rows'] == [{'name': 'a', 'score': '2', 'ratio': 1.25}]
    assert result['truncated'] is True
    assert result['source']['sourceHash'] == hashlib.sha256(before).hexdigest()
    assert path.read_bytes() == before


def test_empty_extensions_table_without_index(tmp_path):
    catalog, path, _ = fixture(tmp_path)
    with closing(sqlite3.connect(path)) as db:
        db.execute(stock_profile()['metadataTables']['gpkg_extensions'])
    catalog['datasets']['approved']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
    assert query(tmp_path, catalog)['returnedCount'] == 3


@pytest.mark.parametrize('sql', [
    'DELETE FROM gpkg_extensions',
    "UPDATE gpkg_extensions SET extension_name = 'vendor_custom'",
    "UPDATE gpkg_extensions SET definition = 'https://example.invalid'",
    "UPDATE gpkg_extensions SET scope = 'read-write'",
    "UPDATE gpkg_extensions SET column_name = 'name'",
    'ALTER TABLE gpkg_extensions ADD COLUMN extra TEXT',
    'DROP TABLE rtree_records_geom_parent',
    'CREATE TABLE rtree_orphan_geom_node(nodeno INTEGER PRIMARY KEY,data)',
    'ALTER TABLE rtree_records_geom_node ADD COLUMN extra TEXT',
    'DROP TRIGGER rtree_records_geom_update6',
    'DROP TRIGGER rtree_records_geom_insert; '
    'CREATE TRIGGER rtree_records_geom_insert AFTER INSERT ON records BEGIN SELECT 1; END',
    'CREATE TRIGGER gpkg_custom AFTER INSERT ON records BEGIN SELECT 1; END',
    'CREATE VIEW extra_view AS SELECT name FROM records',
    'CREATE VIRTUAL TABLE extra_index USING rtree(id, minx, maxx, miny, maxy)',
    'DROP TABLE rtree_records_geom; '
    'CREATE VIRTUAL TABLE rtree_records_geom USING rtree_i32(id, minx, maxx, miny, maxy)',
])
def test_noncanonical_index_rejected_before_gdal(tmp_path, monkeypatch, sql):
    catalog, path, _ = fixture(tmp_path, indexed=True)
    with closing(sqlite3.connect(path)) as db:
        db.executescript(sql)
    catalog['datasets']['approved']['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()

    def unexpected_open(*args, **kwargs):
        pytest.fail('Unsupported schema reached GDAL')

    monkeypatch.setattr(gdal, 'OpenEx', unexpected_open)
    with pytest.raises(backend.Refusal, match='^QUERY_REJECTED$'):
        query(tmp_path, catalog)


def test_filters_bind_literals_limit_and_truncation(tmp_path):
    catalog, _, _ = fixture(tmp_path)
    result = query(tmp_path, catalog, filters=[{'column': 'name', 'op': 'eq', 'value': "a' OR 1=1 --"}], limit=2)
    assert result['rows'] == [] and result['truncated'] is False
    result = query(tmp_path, catalog, limit=2)
    assert result['truncated'] is True and result['returnedCount'] == 2
    result = query(tmp_path, catalog, filters=[{'column': 'ratio', 'op': 'is_null'}])
    assert [r['name'] for r in result['rows']] == ['b']
    result = query(tmp_path, catalog, filters=[{'column': 'score', 'op': 'in', 'value': ['2', '9223372036854775807']}])
    assert [r['name'] for r in result['rows']] == ['a', 'c']


def test_rejections_and_host_authorization(tmp_path):
    catalog, path, _ = fixture(tmp_path)
    for changes in [
        {'extra': True}, {'datasetRef': '../../data.gpkg'}, {'columns': ['name;DROP TABLE records']},
        {'filters': [{'column': 'name', 'op': 'eq', 'value': 'x', 'extra': 1}]},
        {'filters': [{'column': 'name', 'op': 'eq', 'value': {'x': 1}}]},
        {'filters': [{'column': 'name', 'op': 'eq'}]}, {'filters': [{'column': 'name', 'op': 'is_null', 'value': None}]},
        {'filters': [{'column': 'name', 'op': 'in', 'value': []}]}, {'limit': True}, {'output': '../oops.json'}
    ]:
        try: query(tmp_path, catalog, **changes)
        except backend.Refusal: pass
        else: raise AssertionError(changes)
    catalog['datasets']['approved']['sessionIds'] = ['other']
    try: query(tmp_path, catalog)
    except backend.Refusal as error: assert error.code == 'AUTHORIZATION_DENIED'
    else: raise AssertionError('session authorization not enforced')
    assert path.exists()


def test_changed_hash_and_wal_shm_rejected(tmp_path):
    catalog, path, _ = fixture(tmp_path)
    path.write_bytes(path.read_bytes() + b'x')
    try: query(tmp_path, catalog)
    except backend.Refusal as error: assert error.code == 'DATASET_CHANGED'
    else: raise AssertionError('changed source accepted')
    catalog, path, _ = fixture(tmp_path)
    (tmp_path / 'data.gpkg-wal').write_bytes(b'busy')
    try: query(tmp_path, catalog)
    except backend.Refusal as error: assert error.code == 'QUERY_REJECTED'
    else: raise AssertionError('WAL accepted')


def test_symlink_refused(tmp_path):
    catalog, path, _ = fixture(tmp_path)
    outside = tmp_path.parent / (tmp_path.name + '-outside.gpkg'); outside.write_bytes(path.read_bytes())
    path.unlink(); path.symlink_to(outside)
    try: query(tmp_path, catalog)
    except backend.Refusal: pass
    else: raise AssertionError('symlink accepted')
