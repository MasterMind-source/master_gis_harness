"""Small real OGR fixtures, shared by Python and native Host tests."""
import sys
from pathlib import Path
from osgeo import ogr,osr,gdal
gdal.UseExceptions();ogr.UseExceptions()
def fixture(root,family='Point',rows=None):
    path=Path(root)/(family+'.gpkg');s=osr.SpatialReference();s.ImportFromEPSG(4326)
    typ={'Point':ogr.wkbPoint,'LineString':ogr.wkbLineString,'Polygon':ogr.wkbPolygon}[family]
    ds=ogr.GetDriverByName('GPKG').CreateDataSource(str(path));l=ds.CreateLayer('features',s,typ)
    for key,t in [('number',ogr.OFTInteger64),('label',ogr.OFTString),('numeric',ogr.OFTString),('flag',ogr.OFTInteger),('day',ogr.OFTDate)]:l.CreateField(ogr.FieldDefn(key,t))
    wkt={'Point':'POINT (141 35)','LineString':'LINESTRING (141 35,142 36)','Polygon':'POLYGON ((141 35,142 35,142 36,141 35))'}[family]
    for n,label,numeric in rows or [(1,' A ','12'),(2,'NA','bad'),(3,None,'3')]:
        f=ogr.Feature(l.GetLayerDefn());f.SetGeometry(ogr.CreateGeometryFromWkt(wkt));f.SetField('number',n)
        if label is not None:f.SetField('label',label)
        f.SetField('numeric',numeric);f.SetField('flag',n%2);f.SetField('day','2024/02/29');l.CreateFeature(f)
    l=None;ds=None;return path
if __name__=='__main__':
    for family in ('Point','LineString','Polygon'):fixture(sys.argv[1],family)
