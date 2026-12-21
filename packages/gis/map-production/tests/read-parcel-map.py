"""Read the real first-deliverable artifacts independently of tool receipts."""

import hashlib
import json
from pathlib import Path
import sys
import zipfile

from osgeo import gdal

gdal.UseExceptions()

with gdal.OpenEx('parcel-map-starter/dem.tif', gdal.OF_RASTER) as dataset:
    assert dataset.GetSpatialRef().GetAuthorityCode(None) == '32654'
    assert dataset.GetGeoTransform() == (499900, 5, 0, 3950100, 0, -5)

with gdal.OpenEx('buffers.gpkg', gdal.OF_VECTOR) as dataset:
    layer = dataset.GetLayerByName('entrances')
    assert layer.GetSpatialRef().GetAuthorityCode(None) == '32654'
    features = list(layer)
    assert [f['入口名称'] for f in features] == ['西入口', '东入口', '北入口']
    for feature in features:
        xmin, xmax, ymin, ymax = feature.GetGeometryRef().GetEnvelope()
        assert (xmax - xmin, ymax - ymin) == (100, 100)
    assert features[0].GetGeometryRef().Intersects(features[1].GetGeometryRef())

with gdal.OpenEx('flood-exposure.gpkg', gdal.OF_VECTOR) as dataset:
    assert dataset.GetDriver().ShortName == 'GPKG'
    layer = dataset.GetLayerByName('overlay')
    assert layer.GetSpatialRef().GetAuthorityCode(None) == '32654'
    assert sorted((f['入口名称'], f['overlay_风险等级']) for f in layer) == [('东入口', '高风险'), ('西入口', '高风险')]

with gdal.Open('flood-exposure.png') as png:
    assert png.GetDriver().ShortName == 'PNG'
    assert (png.RasterXSize, png.RasterYSize) == (1260, 840)

with zipfile.ZipFile('parcel-delivery.zip') as bundle:
    assert bundle.namelist() == ['data/source.gpkg', 'map/map.png', 'report.json', 'MANIFEST_SHA256.json']
    assert bundle.testzip() is None
    assert bundle.read('data/source.gpkg') == Path('flood-exposure.gpkg').read_bytes()
    assert bundle.read('map/map.png') == Path('flood-exposure.png').read_bytes()
    manifest = bundle.read('MANIFEST_SHA256.json')
    assert hashlib.sha256(manifest).hexdigest() == sys.argv[3]
    entries = json.loads(manifest)['entries']
    assert [e['packagePath'] for e in entries] == bundle.namelist()[:-1]
    for entry in entries:
        assert hashlib.sha256(bundle.read(entry['packagePath'])).hexdigest() == entry['sha256']
    assert [e['source']['callId'] for e in entries[:2]] == sys.argv[1:3]
    assert [e['source']['tool'] for e in entries[:2]] == ['vector.overlay.intersection', 'map.produce']
