import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import backend
from osgeo import ogr, osr


def fixture(tmp_path):
    path = tmp_path / 'data.gpkg'
    driver = ogr.GetDriverByName('GPKG'); ds = driver.CreateDataSource(str(path))
    srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
    layer = ds.CreateLayer('records', srs=srs, geom_type=ogr.wkbPoint, options=['SPATIAL_INDEX=NO'])
    for name, kind in [('name', ogr.OFTString), ('score', ogr.OFTInteger64), ('ratio', ogr.OFTReal)]:
        layer.CreateField(ogr.FieldDefn(name, kind))
    for fid, name, score, ratio in [(3, 'c', 9223372036854775807, 3.5), (1, 'a', 2, 1.25), (2, 'b', None, None)]:
        feature = ogr.Feature(layer.GetLayerDefn()); feature.SetFID(fid); feature.SetField('name', name)
        if score is None: feature.SetFieldNull('score')
        else: feature.SetField('score', score)
        if ratio is None: feature.SetFieldNull('ratio')
        else: feature.SetField('ratio', ratio)
        point = ogr.Geometry(ogr.wkbPoint); point.AddPoint_2D(fid, 2); feature.SetGeometry(point); layer.CreateFeature(feature)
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
