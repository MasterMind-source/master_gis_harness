"""Small offline pilot inputs with known CRS, coordinates and pixel values."""
import struct
from pathlib import Path
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(32654)
with ogr.GetDriverByName('GPKG').CreateDataSource('polygon.gpkg') as db:
    layer = db.CreateLayer('features', srs, ogr.wkbPolygon, options=['SPATIAL_INDEX=NO'])
    layer.CreateField(ogr.FieldDefn('label', ogr.OFTString))
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetField('label', 'sample')
    feature.SetGeometry(ogr.CreateGeometryFromWkt(
        'POLYGON ((500000 3900000,500010 3900000,500010 3900010,500000 3900010,500000 3900000))'))
    layer.CreateFeature(feature)
    layer = None

Path('assets').mkdir()
Path('runs').mkdir()
with gdal.GetDriverByName('GTiff').Create('assets/a.tif', 2, 2, 2, gdal.GDT_Float32) as raster:
    raster.SetGeoTransform([500000, 1, 0, 3900000, 0, -1])
    raster.SetSpatialRef(srs)
    for i, name in enumerate(['green', 'nir'], 1):
        band = raster.GetRasterBand(i)
        band.SetDescription(name)
        band.SetUnitType('1')
        band.Fill(0.25 * i)

header = bytearray(227)
header[:4] = b'LASF'
header[24:26] = bytes([1, 2])
keys = struct.pack('<16H', 1, 1, 0, 3, 1024, 0, 1, 1, 3072, 0, 1, 26918, 3076, 0, 1, 9001)
vlr = struct.pack('<H16sHH32s', 0, b'LASF_Projection', 34735, len(keys), b'GeoKeys') + keys
struct.pack_into('<HIIBHI', header, 94, 227, 227 + len(vlr), 1, 0, 20, 2)
struct.pack_into('<12d', header, 131, 1, 1, 1, 0, 0, 0, 11, 10, 21, 20, 31, 30)
Path('a.las').write_bytes(header + vlr + b''.join(struct.pack('<iii8x', x, x+10, x+20) for x in (10, 11)))
