"""Task-owned D0 polygons with exact areas, fields and refusal cases (CC0)."""
from pathlib import Path
import sys
from osgeo import ogr, osr
ogr.UseExceptions()


def box(x, y, w, h):
    return f'POLYGON (({x} {y},{x+w} {y},{x+w} {y+h},{x} {y+h},{x} {y}))'


def make(path, wkts, epsg=32654, fields=None, geom=ogr.wkbPolygon):
    ds = ogr.GetDriverByName('GPKG').CreateDataSource(str(path))
    s = None
    if epsg:
        s = osr.SpatialReference(); s.ImportFromEPSG(epsg)
    l = ds.CreateLayer('features', s, geom, options=['SPATIAL_INDEX=NO'])
    fields = fields if fields is not None else [('name', ogr.OFTString), ('value', ogr.OFTInteger64), ('nullable', ogr.OFTString), ('real', ogr.OFTReal)]
    for name, kind in fields:
        l.CreateField(ogr.FieldDefn(name, kind))
    for i, wkt in enumerate(wkts):
        f = ogr.Feature(l.GetLayerDefn())
        if wkt is not None:
            f.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        vals = ['feature-' + str(i+1), 9007199254740993 + i, None, 2.25 + i] if len(fields) == 4 else ['conflict'] * len(fields)
        for j, v in enumerate(vals):
            if v is None: f.SetFieldNull(j)
            else: f.SetField(j, v)
        l.CreateFeature(f)
    l = ds = None


def fixtures(root):
    root = Path(root)
    for name, wkts in {'a':[box(0,0,4,4)], 'b':[box(2,1,5,2)], 'disjoint':[box(10,0,2,2)], 'contained':[box(1,1,2,2)], 'touch':[box(4,0,2,4)], 'empty':[], 'multi':[box(0,0,4,4),box(10,0,4,4)], 'cover':[box(-1,-1,30,30)], 'same-side':[box(0,0,4,4),box(2,0,4,4)]}.items():
        make(root/(name+'.gpkg'), wkts)
    make(root/'crs.gpkg',[box(0,0,1,1)],4326)
    make(root/'other-crs.gpkg',[box(0,0,1,1)],3857)
    make(root/'unknown.gpkg',[box(0,0,1,1)],None)
    make(root/'invalid.gpkg',['POLYGON ((0 0,4 4,0 4,4 0,0 0))'])
    make(root/'null.gpkg',[None])
    make(root/'emptygeom.gpkg',['POLYGON EMPTY'])
    make(root/'point.gpkg',['POINT (0 0)'],geom=ogr.wkbPoint)
    make(root/'z.gpkg',['POLYGON Z ((0 0 1,4 0 1,4 4 1,0 0 1))'],geom=ogr.wkbPolygon25D)
    make(root/'m.gpkg',['POLYGON M ((0 0 1,4 0 1,4 4 1,0 0 1))'],geom=ogr.wkbPolygonM)
    make(root/'collision.gpkg',[box(0,0,1,1)],fields=[('overlay_name',ogr.OFTString)])
    make(root/'reserved.gpkg',[box(0,0,1,1)],fields=[('source_a_fid',ogr.OFTString)])


if __name__ == '__main__':
    fixtures(sys.argv[1])
