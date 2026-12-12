"""Prepare independent raster admission, impulse, NoData and cancellation controls."""
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
root = Path(sys.argv[1])
matrix = np.full((11, 11), 8, dtype=np.float32)
matrix[5, 5] = -9999
matrix[3, 3] = 34


def write(name, epsg=26918, rotation=0, dtype=gdal.GDT_Float32, data=matrix):
    height, width = data.shape
    with gdal.GetDriverByName('GTiff').Create(str(root/name), width, height, 1, dtype,
                                             options=['COMPRESS=DEFLATE']) as ds:
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(epsg)
        ds.SetSpatialRef(srs)
        ds.SetGeoTransform((168000, 10, rotation, 3964160, 0, -10))
        band = ds.GetRasterBand(1)
        band.SetNoDataValue(-9999)
        band.SetUnitType('m')
        band.WriteArray(data)


write('control.tif')
write('wrong-crs.tif', epsg=3857)
write('rotated.tif', rotation=1)
write('wrong-type.tif', dtype=gdal.GDT_Float64)
write('empty.tif', data=np.full_like(matrix, -9999))
write('large.tif', data=np.full((510, 510), 8, dtype=np.float32))
write('cell-limit.tif', data=np.full((513, 513), 8, dtype=np.float32))
