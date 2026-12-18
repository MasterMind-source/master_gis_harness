"""Tiny known grids, two epochs, traverse and sample table for the W4 sandbox."""
import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
root = Path('/output')
sys.path.insert(0, '/app')
import runtime
(root/'runtime.json').write_text(json.dumps(dict(schemaVersion='1', gdalVersion=gdal.VersionInfo('RELEASE_NAME'), projData='/usr/share/proj', files=runtime.components(), drivers=runtime.driver_records())))
crs = osr.SpatialReference()
crs.ImportFromEPSG(32650)


def grid(name, bands, size=10):
    h, w = np.shape(bands[0])
    with gdal.GetDriverByName('GTiff').Create(str(root/name), w, h, len(bands), gdal.GDT_Float32) as ds:
        ds.SetGeoTransform((500000, size, 0, 4000000, 0, -size))
        ds.SetSpatialRef(crs)
        for i, data in enumerate(bands, 1):
            ds.GetRasterBand(i).WriteArray(np.array(data))


grid('dem.tif', [[[5, 4, 5], [4, 3, 4], [3, 2, 3]]])
grid('cost.tif', [[[1, 1, 1], [2, 2, 2], [3, 3, 3]]])
grid('before.tif', [[[3, 3], [1, 1]], [[1, 1], [3, 3]]])
grid('after.tif', [np.tile([3, 3, 1, 1], (4, 1)), np.tile([1, 1, 3, 3], (4, 1))], 5)
grid('mask.tif', [[[1, 1], [1, 1]]])
(root/'points.csv').write_text('name,lon,lat\n A ,116,39\nA,116,39\nB,117,40\n')
(root/'wkt.csv').write_text('name,geom_wkt\nC,POINT (117 40)\n')
(root/'later.geojson').write_text('{"type":"FeatureCollection","features":[{"type":"Feature",'
                                '"properties":{"name":"C"},"geometry":{"type":"Point","coordinates":[117,40]}}]}')
with ogr.GetDriverByName('XLSX').CreateDataSource(str(root/'sites.xlsx')) as ds:
    layer = ds.CreateLayer('sites')
    for k in ['name', 'lon', 'lat']:
        layer.CreateField(ogr.FieldDefn(k, ogr.OFTString))
    f = ogr.Feature(layer.GetLayerDefn())
    for k, v in enumerate([' C ', '117', '40']):
        f.SetField(k, v)
    layer.CreateFeature(f)
(root/'observations.json').write_text(json.dumps(dict(x=[[i] for i in range(6)], y=[1, 4, 4, 7, 10, 10],
                                                       coordinates=[[i, 0] for i in range(6)])))
(root/'network.json').write_text(json.dumps(dict(legs=[
    dict(eastM=x, northM=y, interiorDeg=a, riseM=z) for x, y, a, z in
    [(10, 0, 90, 1), (0, 10, 90, 2), (-10, 0, 90, -1), (0, -9.75, 90.125, -1.875)]])))
(root/'pair.json').write_text(json.dumps(dict(red=1, nir=2, resampling='nearest')))
(root/'style.json').write_text(json.dumps(dict(schemaVersion=1, upperBounds=[3.5],
    classes=[dict(color='#176635', label='Low'), dict(color='#422617', label='High')],
    noData=dict(label='Missing', color='#555555'))))
