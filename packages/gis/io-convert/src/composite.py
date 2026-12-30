"""Import a single UTF-8 table or workbook sheet in traditional longitude/latitude order."""
import json
import math
from pathlib import Path
import sys

# runtime selects the pinned BLAS backend before GDAL loads native libraries.
sys.path.insert(0, '/app')
import runtime
from runtime import gdal, ogr, osr
runtime.verify(json.loads(Path('/input/runtime.json').read_bytes()))
job = json.load(sys.stdin)
source, = job['inputs']
target = job['output']
options = job['options']


def require(condition):
    if not condition:
        raise ValueError('Invalid table, geometry or readback')


def rows():
    if source.endswith('.csv'):
        import csv
        with open(source, encoding='utf-8-sig', newline='') as stream:
            yield from csv.reader(stream, strict=True)
    else:
        require(source.endswith(('.xlsx', '.xls')))
        gdal.SetConfigOption('OGR_XLSX_HEADERS', 'FORCE')
        gdal.SetConfigOption('OGR_XLS_HEADERS', 'FORCE')
        ds = gdal.OpenEx(source, gdal.OF_VECTOR, allowed_drivers=['XLSX', 'XLS'])
        require(ds.GetLayerCount() == 1)
        layer = ds.GetLayer(0)
        yield [f.name for f in layer.schema]
        for feature in layer:
            yield [feature.GetFieldAsString(i) for i in range(feature.GetFieldCount())]


records = rows()
names = [v.strip() for v in next(records)]
require(0 < len(names) <= 128 and all(names) and len({n.casefold() for n in names}) == len(names)
        and not {'fid', 'geom'}.intersection(n.casefold() for n in names))
require(set(options) in ({'longitude', 'latitude'}, {'wkt'}) and set(options.values()) <= set(names))
seen = set()
clean = []
removed = 0
for index, row in enumerate(records, 1):
    require(index <= job['maxFeatures'] and len(row) == len(names))
    values = tuple(v.strip() for v in row)
    if values in seen:
        removed += 1
        continue
    seen.add(values)
    obj = dict(zip(names, values))
    if 'wkt' in options:
        geom = ogr.CreateGeometryFromWkt(obj[options['wkt']])
    else:
        geom = ogr.Geometry(ogr.wkbPoint)
        geom.AddPoint_2D(float(obj[options['longitude']]), float(obj[options['latitude']]))
    require(geom and geom.IsValid() and not geom.IsEmpty() and geom.GetCoordinateDimension() == 2)
    x0, x1, y0, y1 = geom.GetEnvelope()
    require(-180 <= x0 <= x1 <= 180 and -90 <= y0 <= y1 <= 90 and all(map(math.isfinite, geom.GetEnvelope())))
    clean.append((values, geom))
require(clean and len({geom.GetGeometryType() for _, geom in clean}) == 1)
driver = {'.gpkg': 'GPKG', '.geojson': 'GeoJSON'}[Path(target).suffix]
if not job.get('verify'):
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(4326)
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    with ogr.GetDriverByName(driver).CreateDataSource(target) as ds:
        layer = ds.CreateLayer('clean', crs, clean[0][1].GetGeometryType())
        for name in names:
            layer.CreateField(ogr.FieldDefn(name, ogr.OFTString))
        for fields, geometry in clean:
            feature = ogr.Feature(layer.GetLayerDefn())
            for i, value in enumerate(fields):
                feature.SetField(i, value)
            feature.SetGeometry(geometry)
            layer.CreateFeature(feature)
else:
    ds = gdal.OpenEx(target, gdal.OF_VECTOR, allowed_drivers=[driver])
    layer = ds.GetLayer(0)
    require([f.name for f in layer.schema] == names and layer.GetFeatureCount() == len(clean))
    for feature, (fields, expected) in zip(layer, clean, strict=True):
        require(tuple(feature.GetFieldAsString(i) for i in range(len(names))) == fields
                and feature.GetGeometryRef().Equals(expected))
    print(json.dumps(dict(featureCount=layer.GetFeatureCount(), crsEpsg=int(layer.GetSpatialRef().GetAuthorityCode(None)),
                          duplicatesRemoved=removed)))
