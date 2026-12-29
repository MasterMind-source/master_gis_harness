"""CC0 synthetic D0: control monuments and infrastructure footprints, not field truth."""
from pathlib import Path
import sys
from osgeo import ogr, osr
ogr.UseExceptions(); osr.UseExceptions()
root=Path(sys.argv[1]);root.mkdir(parents=True,exist_ok=True)
shapes={'Point':'POINT (141 35)','LineString':'LINESTRING (141 35,141.01 35.01,141.02 35.015)','Polygon':'POLYGON ((141 35,141.01 35,141.01 35.01,141 35.01,141 35),(141.002 35.002,141.002 35.004,141.004 35.004,141.004 35.002,141.002 35.002))','MultiPoint':'MULTIPOINT ((141 35),(141.01 35.01))','MultiLineString':'MULTILINESTRING ((141 35,141.01 35.01),(141.02 35.02,141.03 35.01))','MultiPolygon':'MULTIPOLYGON (((141 35,141.01 35,141.01 35.01,141 35.01,141 35)),((141.02 35.02,141.03 35.02,141.03 35.03,141.02 35.03,141.02 35.02)))','Z':'POINT Z (141 35 10)','M':'POINT M (141 35 10)','invalid':'POLYGON ((141 35,141.01 35.01,141 35.01,141.01 35,141 35))','range':'POINT (141 95)','axis':'POINT (35 141)'}
for kind,wkt in shapes.items():
 for epsg in ([4326,32654] if kind in list(shapes)[:6] else [4326]):
  s=osr.SpatialReference();s.ImportFromEPSG(4326);s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
  t=osr.SpatialReference();t.ImportFromEPSG(epsg);t.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
  geom=ogr.CreateGeometryFromWkt(wkt)
  if epsg!=4326:geom.Transform(osr.CoordinateTransformation(s,t))
  d=ogr.GetDriverByName('GPKG').CreateDataSource(str(root/f'{kind}-{epsg}.gpkg'));l=d.CreateLayer('features',t,geom.GetGeometryType())
  for name,typ in [('name',ogr.OFTString),('count',ogr.OFTInteger),('height',ogr.OFTReal),('nullable',ogr.OFTString)]:l.CreateField(ogr.FieldDefn(name,typ))
  for i in range(2):
   f=ogr.Feature(l.GetLayerDefn());f.SetField('name','東京 α');f.SetField('count',i);f.SetField('height',12.125);f.SetFieldNull('nullable');f.SetGeometry(geom);l.CreateFeature(f)
  f=None;l=None;d=None
for name,epsg,n in [('unknown',3857,1),('no-crs',None,1),('geographic',4269,1),('empty',4326,0),('many',4326,100001)]:
 s=None
 if epsg is not None:
  s=osr.SpatialReference();s.ImportFromEPSG(epsg)
 d=ogr.GetDriverByName('GPKG').CreateDataSource(str(root/f'{name}.gpkg'));l=d.CreateLayer('features',s,ogr.wkbPoint);l.StartTransaction()
 for _ in range(n):
  f=ogr.Feature(l.GetLayerDefn());f.SetGeometry(ogr.CreateGeometryFromWkt('POINT (141 35)'));l.CreateFeature(f)
 l.CommitTransaction();f=None;l=None;d=None
