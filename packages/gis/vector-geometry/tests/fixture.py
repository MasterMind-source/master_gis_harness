"""CC0 synthetic truth; Natural Earth Luxembourg subset is public-domain generalized data."""
from pathlib import Path
import sys
from osgeo import ogr, osr, gdal
ogr.UseExceptions()
gdal.UseExceptions()
DATA = Path(__file__).parent / 'data'


def make(root, name, wkts, epsg=32631, attrs=None, declared=None):
    srs = osr.SpatialReference()
    if epsg is not None:
        srs.ImportFromEPSG(epsg)
    else:
        srs = None
    geometries = [ogr.CreateGeometryFromWkt(w) if w else None for w in wkts]
    output = ogr.GetDriverByName('GPKG').CreateDataSource(str(Path(root) / (name + '.gpkg')))
    layer = output.CreateLayer('features', srs, declared if declared is not None else next(g.GetGeometryType() for g in geometries if g is not None), options=['SPATIAL_INDEX=NO'])
    for fname, typ in [('label', ogr.OFTString), ('value', ogr.OFTInteger64), ('nullable', ogr.OFTString), ('real', ogr.OFTReal), ('binary', ogr.OFTBinary), ('day', ogr.OFTDate)]:
        layer.CreateField(ogr.FieldDefn(fname, typ))
    for i, geom in enumerate(geometries):
        f = ogr.Feature(layer.GetLayerDefn())
        f.SetFID(10 + i * 7)
        if geom:
            f.SetGeometry(geom)
        f.SetField('label', (attrs or ['café 东京'])[i % len(attrs or ['café 东京'])])
        f.SetField('value', 9007199254740993 + i)
        f.SetFieldNull('nullable')
        f.SetField('real', 1.25)
        f.SetFieldBinaryFromHexString('binary', '00FF0123')
        f.SetField('day', '2024-02-29')
        layer.CreateFeature(f)
    f, layer, output = None, None, None


def fixtures(root):
    Path(root).mkdir(parents=True, exist_ok=True)
    rectangle = 'POLYGON ((0 0,10 0,10 6,0 6,0 0))'
    hole = 'POLYGON ((0 0,10 0,10 6,0 6,0 0),(2 2,2 4,4 4,4 2,2 2))'
    line = 'LINESTRING (0 0,3 4,6 4)'
    make(root, 'polygon', [rectangle, hole])
    make(root, 'line', [line])
    make(root, 'wiggle', ['LINESTRING (0 0,1 0.05,2 -0.05,3 0,4 0)'])
    make(root, 'multipolygon', ['MULTIPOLYGON (((0 0,10 0,10 6,0 6,0 0)),((20 0,22 0,22 2,20 2,20 0)))'])
    make(root, 'multiline', ['MULTILINESTRING ((0 0,3 4,6 4),(10 0,10 5))'])
    make(root, 'point', ['POINT (1 2)'])
    make(root, 'multipoint', ['MULTIPOINT ((1 2),(3 4))'])
    make(root, 'bowtie', ['POLYGON ((0 0,4 4,0 4,4 0,0 0))', rectangle])
    make(root, 'collapse', ['POLYGON ((0 0,1 0,2 0,0 0))'])
    make(root, 'collectionrepair', ['POLYGON ((0 0,4 0,4 4,2 4,2 6,2 4,0 4,0 0))'])
    make(root, 'geographic', [rectangle], 4326)
    make(root, 'feet', [rectangle], 2263)
    make(root, 'missingcrs', [rectangle], None)
    make(root, 'z', ['LINESTRING Z (0 0 1,1 1 2)'])
    make(root, 'm', ['LINESTRING M (0 0 1,1 1 2)'])
    make(root, 'null', [None, rectangle])
    make(root, 'empty', ['POLYGON EMPTY'])
    make(root, 'mixed', [rectangle, line], declared=ogr.wkbUnknown)
    make(root, 'nan', ['LINESTRING (0 0,nan 1)'])
    make(root, 'emptylayer', [], declared=ogr.wkbPolygon)
    real = DATA / 'D2-luxembourg.geojson'
    if real.exists():
        ds = ogr.Open(str(real))
        f = ds.GetLayer(0).GetNextFeature()
        g = f.GetGeometryRef().Clone()
        source = osr.SpatialReference(); source.ImportFromEPSG(4326); source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        target = osr.SpatialReference(); target.ImportFromEPSG(32632); target.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        g.Transform(osr.CoordinateTransformation(source, target))
        out = ogr.GetDriverByName('GPKG').CreateDataSource(str(Path(root) / 'luxembourg.gpkg'))
        layer = out.CreateLayer('features', target, g.GetGeometryType(), options=['SPATIAL_INDEX=NO'])
        for i in range(f.GetFieldCount()):
            layer.CreateField(f.GetDefnRef().GetFieldDefn(i))
        nf = ogr.Feature(layer.GetLayerDefn()); nf.SetFrom(f); nf.SetFID(10); nf.SetGeometry(g)
        layer.CreateFeature(nf)
        nf, layer, out = None, None, None


if __name__ == '__main__':
    fixtures(sys.argv[1])
