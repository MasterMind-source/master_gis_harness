"""CC0 pinned planar inputs and independent rectangle arithmetic for the SDK Session."""
import hashlib
import json
from pathlib import Path
import sys
from osgeo import gdal, ogr, osr

STAMP = '2000-01-01T00:00:00.000Z'
CASES = {
    'valid.gpkg': ('features', [(1, 'POLYGON((0 0,1 0,1 1,0 1,0 0))')]),
    'coverage.gpkg': ('features', [(21, 'POLYGON((0 0,5 0,5 4,0 4,0 0))'), (22, 'POLYGON((4 1,10 1,10 4,4 4,4 1))')]),
    'domain.gpkg': ('coverage', [(99, 'POLYGON((0 0,16 0,16 4,0 4,0 0))')]),
    'bowtie.gpkg': ('features', [(11, 'POLYGON((0 0,2 2,0 2,2 0,0 0))')]),
}


def create(root):
    gdal.SetConfigOption('OGR_CURRENT_DATE', STAMP)
    root.mkdir(parents=True, exist_ok=True)
    for name, (layer_name, rows) in CASES.items():
        if (root / name).exists():
            raise RuntimeError('Refuse to replace existing pinned fixture')
        ds = ogr.GetDriverByName('GPKG').CreateDataSource(str(root / name))
        srs = osr.SpatialReference(); srs.ImportFromEPSG(32654)
        layer = ds.CreateLayer(layer_name, srs, ogr.wkbPolygon)
        for fid, wkt in rows:
            feature = ogr.Feature(layer.GetLayerDefn()); feature.SetFID(fid)
            feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
            assert layer.CreateFeature(feature) == 0
        layer = ds = None


def verify(root):
    for name, (layer_name, rows) in CASES.items():
        ds = ogr.Open(str(root / name), 0)
        assert ds is not None and ds.GetLayerCount() == 1
        layer = ds.GetLayerByName(layer_name)
        assert layer.GetFeatureCount() == len(rows)
        assert layer.GetSpatialRef().GetAuthorityCode(None) == '32654'
        for fid, wkt in rows:
            f = layer.GetFeature(fid)
            assert f.GetGeometryRef().ExportToWkt() == ogr.CreateGeometryFromWkt(wkt).ExportToWkt()
        ds = None
    # A=5*4, B=6*3, A∩B=1*3; domain=16*4; gap=64-(20+18-3).
    return {'overlapArea': 1 * 3, 'gapArea': 16 * 4 - (5 * 4 + 6 * 3 - 1 * 3),
            'sha256': {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in CASES}}


if __name__ == '__main__':
    ogr.UseExceptions(); osr.UseExceptions()
    root = Path(sys.argv[2])
    if sys.argv[1] == 'create': create(root)
    print(json.dumps(verify(root)))
