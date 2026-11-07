"""Independent CC0 exact oracle for the SDK Session's two D0 overlay outputs."""
import json
from pathlib import Path
import sys
from osgeo import gdal, ogr, osr

ogr.UseExceptions()
STAMP = '2000-01-01T00:00:00.000Z'
FIELDS = [('name', ogr.OFTString), ('value', ogr.OFTInteger64), ('nullable', ogr.OFTString), ('real', ogr.OFTReal), ('source_a_fid', ogr.OFTString), ('source_a_row', ogr.OFTInteger64), ('overlay_name', ogr.OFTString), ('overlay_value', ogr.OFTInteger64), ('overlay_nullable', ogr.OFTString), ('overlay_real', ogr.OFTReal), ('source_b_fid', ogr.OFTString), ('source_b_row', ogr.OFTInteger64)]
BOTH = ['feature-1', 9007199254740993, None, 2.25, '1', 1] * 2
ROWS = [
 ('MULTIPOLYGON (((4 1,2 1,2 3,4 3,4 1)))', BOTH),
 ('MULTIPOLYGON (((4 0,0 0,0 4,4 4,4 3,2 3,2 1,4 1,4 0)))', BOTH[:6] + [None]*6),
 ('MULTIPOLYGON (((7 3,7 1,4 1,4 3,7 3)))', [None]*6 + BOTH[6:]),
]

def verify(root):
    facts = {}
    for name, count, areas in [('intersection', 1, [4]), ('union', 3, [4, 12, 6])]:
        ds = ogr.Open(str(root / (name + '.gpkg')), 0)
        assert ds is not None and ds.GetLayerCount() == 1
        layer = ds.GetLayer(0)
        assert layer.GetName() == 'overlay' and layer.GetFeatureCount() == count
        expected_crs = osr.SpatialReference(); expected_crs.ImportFromEPSG(32654)
        expected_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        assert layer.GetSpatialRef().IsSame(expected_crs)
        assert [(f.GetName(), f.GetType()) for f in layer.schema] == FIELDS
        for index, feature in enumerate(layer):
            geometry = feature.GetGeometryRef()
            expected = ogr.CreateGeometryFromWkt(ROWS[index][0])
            assert geometry.IsValid() and geometry.GetGeometryName() == 'MULTIPOLYGON'
            assert geometry.SymmetricDifference(expected).IsEmpty()
            assert geometry.GetArea() == areas[index]
            assert [feature.GetField(i) for i in range(len(FIELDS))] == ROWS[index][1]
            assert feature.GetFID() == index + 1
        facts[name] = {'count': count, 'areas': areas, 'attributesAndLineage': True}
        ds = None
    return facts

def create(root):
    gdal.SetConfigOption('OGR_CURRENT_DATE', STAMP)
    for name, count in [('intersection', 1), ('union', 3)]:
        dest = ogr.GetDriverByName('GPKG').CreateDataSource(str(root / (name + '.gpkg')))
        srs = osr.SpatialReference(); srs.ImportFromEPSG(32654)
        layer = dest.CreateLayer('overlay', srs, ogr.wkbMultiPolygon, options=['FID=fid', 'GEOMETRY_NAME=geom', 'SPATIAL_INDEX=NO'])
        for field, kind in FIELDS: layer.CreateField(ogr.FieldDefn(field, kind))
        dest.StartTransaction()
        for wkt, attrs in ROWS[:count]:
            feature = ogr.Feature(layer.GetLayerDefn()); feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
            for index, value in enumerate(attrs):
                if value is None: feature.SetFieldNull(index)
                else: feature.SetField(index, value)
            layer.CreateFeature(feature)
        dest.CommitTransaction(); layer = dest = None
        path = root / (name + '.gpkg')
        contents = bytearray(path.read_bytes())
        contents[24:28] = (1).to_bytes(4, 'big')
        contents[92:96] = (1).to_bytes(4, 'big')
        path.write_bytes(contents)

if __name__ == '__main__':
    root = Path(sys.argv[2])
    if sys.argv[1] == 'create': create(root)
    print(json.dumps(verify(root)))
