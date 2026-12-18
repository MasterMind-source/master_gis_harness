"""Deterministic projected observations, paired quality masks and independent holdouts."""
import hashlib
import json
import sqlite3
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
root = Path('/output')
crs = osr.SpatialReference()
crs.ImportFromEPSG(32650)
transform = [500000, 10, 0, 4000000, 0, -10]


def layer(file, name, columns, rows):
    with ogr.GetDriverByName('GPKG').CreateDataSource(str(root/file)) as ds:
        target = ds.CreateLayer(name, crs, ogr.CreateGeometryFromWkt(rows[0][0]).GetGeometryType())
        for k, v in zip(columns, rows[0][1:], strict=True):
            target.CreateField(ogr.FieldDefn(k, ogr.OFTReal if isinstance(v, float) else ogr.OFTString))
        for wkt, *attrs in rows:
            f = ogr.Feature(target.GetLayerDefn())
            f.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
            for k, v in zip(columns, attrs, strict=True):
                f.SetField(k, v)
            target.CreateFeature(f)


def raster(name, values, unit=None, byte=False):
    h, w = values.shape
    with gdal.GetDriverByName('GTiff').Create(str(root/name), w, h, 1, gdal.GDT_Byte if byte else gdal.GDT_Float32) as ds:
        ds.SetSpatialRef(crs)
        ds.SetGeoTransform(transform)
        band = ds.GetRasterBand(1)
        if not byte:
            band.SetNoDataValue(-9999)
            band.SetUnitType(unit)
        band.WriteArray(values)


areas, sites = [], []
for j in range(3):
    for i in range(3):
        x, y = 500000+i*10, 3999900+j*10
        value = float(1+i+j*3)
        areas.append((f'POLYGON (({x} {y},{x+10} {y},{x+10} {y+10},{x} {y+10},{x} {y}))', str(len(areas)), value))
        sites.append((f'POINT ({x} {y})', value))
layer('areas.gpkg', 'areas', ['code', 'score'], areas)
layer('sites.gpkg', 'samples', ['value'], sites)
layer('tracks.gpkg', 'samples', ['row_id', 'object_id', 'observed_at'], [
    (f'POINT ({500000+i*30} {3999900+i*40})', f'r{i}', obj, f'2024-01-01T{time}:00Z')
    for i, obj, time in [(1,'A','00:05'),(0,'A','00:00'),(2,'A','02:00'),(3,'B','01:00'),(4,'B','01:05')]])
nodes = [(500000,3999900),(500030,3999900),(500060,3999900),(500030,3999940),(500060,3999940)]
layer('roads.gpkg', 'roads', ['source_id','road_level','travel_dir'], [
    (f'LINESTRING ({nodes[a][0]} {nodes[a][1]},{nodes[b][0]} {nodes[b][1]})', f'e{i}', '0', direction)
    for i,(a,b,direction) in enumerate([(0,1,'both'),(1,2,'both'),(1,3,'both'),(3,4,'forward'),(4,2,'forward')])])
with sqlite3.connect(root/'events.sqlite') as db:
    db.execute('CREATE TABLE events(id INTEGER PRIMARY KEY,observed_at TEXT,score REAL)')
    db.executemany('INSERT INTO events VALUES(?,?,?)', [(i, f'2024-01-0{i}T00:00:00Z', i*1.5) for i in range(1,6)])
db.close()
for t in range(4):
    a = np.arange(12).reshape(3,4) + t*2.
    a[0,0] = -9999
    raster(f'epoch{t}.tif', a, 'K')
    qa = np.ones_like(a, dtype=np.uint8)
    qa[1,t] = 0
    raster(f'qa{t}.tif', qa, byte=True)


def digest(name):
    return hashlib.sha256((root/name).read_bytes()).hexdigest()


train = [2,3,4,5,6]
test = [3,4,5,2]
y = [1,3,2,4,5]
slope, intercept = np.polyfit(np.array(train)/2, y, 1)
prediction = np.full((2,5), -9999.)
prediction[1,:4] = intercept + slope * np.array(test)/2
raster('prediction.tif', prediction, 'mg/L')
with gdal.GetDriverByName('GTiff').Create(str(root/'scene.tif'),5,2,4,gdal.GDT_Float32) as scene:
    scene.SetSpatialRef(crs)
    scene.SetGeoTransform(transform)
    scene.GetRasterBand(3).Fill(2)
    scene.GetRasterBand(4).WriteArray(np.array([train, test+[0]]))
for row, (role, ratios, measured) in enumerate([('training',train,y),('validation',test,[2,3,5,1])]):
    csv = role+'.csv'
    (root/csv).write_text('id,Chl-a\n'+''.join(f'{role}{i},{v}\n' for i,v in enumerate(measured)))
    records = [dict(dataset_role=role, original_id=role+str(i), source_row=i+2, duplicate_id=False,
                    measured_value=measured[i], measured_unit='mg/L', x=500005+i*10, y=3999995-row*10, row=row, col=i,
                    bands=[dict(band=4,status='OK',value=v),dict(band=3,status='OK',value=2)]) for i,v in enumerate(ratios)]
    (root/(role+'.json')).write_text(json.dumps(dict(schema='raster-samples/1',success=True,summary=dict(rows=len(records)),
        parameters=dict(datasetRole=role,measuredUnit='mg/L',columns=dict(measured='Chl-a')),
        source=dict(path='scene.tif',sha256=digest('scene.tif')),table=dict(path=csv,sha256=digest(csv)),
        raster_crs_wkt=crs.ExportToWkt(),transform=transform,records=records)))
(root/'declared.json').write_text(json.dumps(dict(schema_id='regression-assumptions/1',status='completed',
    basis='Synthetic independent errors for a predeclared numeric predictor.',
    declaration=dict(sampling='independent_cross_section',innovation='independent_heteroskedastic',
                     exogeneity='asserted',mean_specification='predeclared_linear'))))
(root/'observations.json').write_text(json.dumps(dict(x=[[i] for i in range(6)], y=[1,4,4,7,10,10],
                                                       coordinates=[[i,0] for i in range(6)])))
