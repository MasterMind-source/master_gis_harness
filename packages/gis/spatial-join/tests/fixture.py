"""Deterministic small GeoPackages; independent manually enumerated pair identities."""
from pathlib import Path
from osgeo import ogr, osr
import sys

ogr.UseExceptions()

def make(path, wkts, values=None, geometry=ogr.wkbPoint, epsg=4326, *, names=('category', 'amount')):
    ds=ogr.GetDriverByName('GPKG').CreateDataSource(str(path))
    srs=osr.SpatialReference();srs.ImportFromEPSG(epsg)
    layer=ds.CreateLayer('features',srs,geometry)
    layer.CreateField(ogr.FieldDefn(names[0],ogr.OFTString))
    layer.CreateField(ogr.FieldDefn(names[1],ogr.OFTInteger64))
    for i,wkt in enumerate(wkts):
        f=ogr.Feature(layer.GetLayerDefn());f.SetFID(i+1)
        attributes=values[i] if values else ('same',i+1)
        for name,value in zip(names, attributes, strict=True):
            if value is None:f.SetFieldNull(name)
            else:f.SetField(name,value)
        if wkt is not None:f.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        layer.CreateFeature(f)
    ds=None


def fixtures(root):
    root=Path(root)
    make(root/'a.gpkg',['POINT(1 1)','POINT(3 1)','POINT(9 9)',None,'POINT EMPTY'], [('same',1),('same',2),(None,3),(None,None),(None,4)])
    make(root/'b.gpkg',['POLYGON((0 0,2 0,2 2,0 2,0 0))','POLYGON((0 0,4 0,4 2,0 2,0 0))',None], [('b',10),('b',None),('b',99)],ogr.wkbPolygon)

if __name__=='__main__':fixtures(sys.argv[1])
