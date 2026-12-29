#!/usr/bin/env python3
"""Known-answer planar fixtures; OGR construction does not compute expected areas."""
import sys
from osgeo import ogr, osr
root = sys.argv[1]
srs = osr.SpatialReference(); srs.ImportFromEPSG(32654)
def make(filename, name, rows, geometry=ogr.wkbPolygon, epsg=None):
    crs=srs
    if epsg:
        crs=osr.SpatialReference();crs.ImportFromEPSG(epsg)
    ds=ogr.GetDriverByName('GPKG').CreateDataSource(f'{root}/{filename}')
    layer=ds.CreateLayer(name,crs,geometry)
    if filename == 'nonfinite.gpkg':
        layer.CreateField(ogr.FieldDefn('label', ogr.OFTString))
    for fid,wkt in rows:
        feature=ogr.Feature(layer.GetLayerDefn());feature.SetFID(fid)
        if wkt == 'NONFINITE':
            feature.SetField('label', 'private_topology_feature')
            ring=ogr.Geometry(ogr.wkbLinearRing)
            for x,y in [(0,0),(1,0),(1,float('inf')),(0,0)]:ring.AddPoint_2D(x,y)
            geom=ogr.Geometry(ogr.wkbPolygon);geom.AddGeometry(ring);feature.SetGeometry(geom)
        elif wkt is not None:feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        assert layer.CreateFeature(feature)==0
    ds=None
small='POLYGON((0 0,1 0,1 1,0 1,0 0))'
big='POLYGON((0 0,4 0,4 4,0 4,0 0))'
make('bowtie.gpkg','features',[(11,'POLYGON((0 0,2 2,0 2,2 0,0 0))')])
make('overlap.gpkg','features',[(21,'POLYGON((0 0,2 0,2 2,0 2,0 0))'),(22,'POLYGON((1 0,3 0,3 2,1 2,1 0))')])
make('shared.gpkg','features',[(31,small),(32,'POLYGON((1 0,2 0,2 1,1 1,1 0))')])
make('mixed.gpkg','features',[(31,small),(32,'POINT(1 1)')])
make('gap.gpkg','features',[(41,'POLYGON((0 0,1 0,1 2,0 2,0 0))'),(42,'POLYGON((2 0,3 0,3 2,2 2,2 0))')])
make('domain.gpkg','coverage',[(99,'POLYGON((0 0,3 0,3 2,0 2,0 0))')])
make('large-domain.gpkg','coverage',[(99,big)])
make('contain.gpkg','features',[(51,big),(52,'POLYGON((1 1,2 1,2 2,1 2,1 1))')])
make('equal.gpkg','features',[(1,small),(2,small)])
make('domain-equal.gpkg','features',[(1,'POLYGON((0 0,3 0,3 2,0 2,0 0))')])
make('line.gpkg','features',[(61,'LINESTRING(0 0,2 2,0 2,2 0)')],ogr.wkbLineString)
make('null.gpkg','features',[(1,None)])
make('empty.gpkg','features',[(1,'POLYGON EMPTY')])
make('empty-source.gpkg','features',[])
make('empty-domain.gpkg','coverage',[])
make('nonself-invalid.gpkg','features',[(1,'POLYGON((0 0,3 0,3 2,0 2,0 0),(5 5,6 5,6 6,5 6,5 5))')])
make('z.gpkg','features',[(1,'POLYGON Z((0 0 1,1 0 1,1 1 1,0 0 1))')],ogr.wkbPolygon25D)
make('m.gpkg','features',[(1,'POLYGON M((0 0 1,1 0 1,1 1 1,0 0 1))')],ogr.wkbPolygonM)
make('unknown.gpkg','features',[(1,small)],ogr.wkbUnknown)
make('collection.gpkg','features',[(1,'GEOMETRYCOLLECTION (POINT (0 0))')],ogr.wkbGeometryCollection)
make('geographic.gpkg','features',[(1,small)],epsg=4326)
make('mixed-domain.gpkg','coverage',[(1,big)],epsg=3857)
make('nonfinite.gpkg','features',[(1,'NONFINITE')])
