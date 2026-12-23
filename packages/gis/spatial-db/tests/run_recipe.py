"""Run the real SQLite worker on an approved fixture without a sandbox launch."""
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys

from osgeo import ogr, osr


app, staged, root = map(Path, sys.argv[1:])
spec = spec_from_file_location('backend', app / 'backend.py')
backend = module_from_spec(spec)
spec.loader.exec_module(backend)

path = root / 'data.gpkg'
if not path.exists():
    source = ogr.GetDriverByName('GPKG').CreateDataSource(str(path))
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(26918)
    layer = source.CreateLayer('records', srs, ogr.wkbPoint, options=['SPATIAL_INDEX=NO'])
    layer.CreateField(ogr.FieldDefn('name', ogr.OFTString))
    layer.CreateField(ogr.FieldDefn('seq', ogr.OFTInteger64))
    for fid, x, y, name, seq in (
        (3, 3, 2, 'other-edge', 3), (1, 1, 2, 'edge', 9223372036854775807),
        (2, 2, 2, 'middle', None), (4, 4, 4, 'outside', 4),
    ):
        feature = ogr.Feature(layer.GetLayerDefn())
        feature.SetFID(fid)
        feature.SetField('name', name)
        if seq is None:
            feature.SetFieldNull('seq')
        else:
            feature.SetField('seq', seq)
        geom = ogr.Geometry(ogr.wkbPoint)
        geom.AddPoint_2D(x, y)
        feature.SetGeometry(geom)
        assert layer.CreateFeature(feature) == 0
    layer = None
    source = None

private = root / 'private'
private.mkdir(exist_ok=True)
(private / 'snapshot.gpkg').unlink(missing_ok=True)
before = path.read_bytes()
identity = path.stat().st_ino
catalog = {'version': 1, 'root': str(root), 'datasets': {'approved': {
    'path': path.name, 'revision': 'test', 'sha256': sha256(before).hexdigest(), 'sessionIds': ['s1'],
    'layers': {'records': {'table': 'records', 'primaryKey': 'fid', 'columns': {'fid': 'int64', 'name': 'text', 'seq': 'int64'}}},
}}}
job = json.load(sys.stdin)
journal = path.with_suffix('.gpkg-wal')
if job.pop('activeJournal', False):
    journal.write_bytes(b'active')
try:
    result = backend.run(dict(job, catalog=catalog, sessionId='s1', callId='c1', private=str(private)),
                         staged=staged, app=app)
    assert (private / 'snapshot.gpkg').stat().st_ino != identity
    assert path.read_bytes() == before and path.stat().st_ino == identity
except backend.Refusal as error:
    result = {'code': error.code}
finally:
    journal.unlink(missing_ok=True)
print(json.dumps(result))
