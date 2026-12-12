"""Generate a deterministic numerical and format control for native GRASS tests."""
from pathlib import Path
import json
import sys
import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
root = Path(sys.argv[1])
size = 7
matrix = np.full((size, size), -9999, dtype=np.float32)
matrix[0, 0:3] = [2, 4, 100]
matrix[1, 0:3] = [8, -9999, 9]
matrix[5, 5] = 42


def write(name, epsg=26918, rotation=0, dtype=gdal.GDT_Float32, data=matrix):
    with gdal.GetDriverByName('GTiff').Create(str(root/name), size, size, 1, dtype) as ds:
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
print(json.dumps(dict(matrix=matrix.tolist())))
