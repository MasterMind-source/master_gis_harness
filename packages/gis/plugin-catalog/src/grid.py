"""Read bounded metre grids and compare every staged GeoTIFF sample before publication."""
import json
import sys

import numpy as np
from osgeo import gdal

gdal.UseExceptions()
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
job = json.load(sys.stdin)
options = job['options']
missing = -1.7976931348623157e308


def require(ok):
    if not ok:
        raise ValueError('Invalid grid, parameters or readback')


def read(path, bands):
    dataset = gdal.OpenEx(path, gdal.OF_RASTER, allowed_drivers=['GTiff'])
    crs = dataset.GetSpatialRef()
    t = dataset.GetGeoTransform()
    require(crs and crs.IsProjected() and crs.GetLinearUnits() == 1 and t[1] > 0 and t[5] < 0
            and t[2] == t[4] == 0 and dataset.RasterCount == bands
            and 0 < dataset.RasterXSize * dataset.RasterYSize <= job['maxCells'])
    return dataset


def same(a, b):
    return (a.RasterXSize == b.RasterXSize and a.RasterYSize == b.RasterYSize
            and a.GetGeoTransform() == b.GetGeoTransform() and a.GetSpatialRef().IsSame(b.GetSpatialRef()))


def values(dataset, index=1):
    band = dataset.GetRasterBand(index)
    data = band.ReadAsArray().astype(float)
    data[band.GetMaskBand().ReadAsArray() == 0] = np.nan
    return data * (1 if band.GetScale() is None else band.GetScale()) + (band.GetOffset() or 0)


def area(grid):
    t = grid.GetGeoTransform()
    return -t[1] * t[5]


def publish(grid, layers, valid):
    path = job['output']
    require(path.endswith('.tif') and valid.any())
    if not job.get('verify'):
        with gdal.GetDriverByName('GTiff').Create(path, grid.RasterXSize, grid.RasterYSize,
                                                  len(layers), gdal.GDT_Float64, ['COMPRESS=DEFLATE']) as out:
            out.SetGeoTransform(grid.GetGeoTransform())
            out.SetSpatialRef(grid.GetSpatialRef())
            for i, (name, data) in enumerate(layers.items(), 1):
                band = out.GetRasterBand(i)
                band.SetDescription(name)
                band.SetNoDataValue(missing)
                band.WriteArray(np.where(valid, data, missing))
        sys.exit(0)
    out = read(path, len(layers))
    require(same(out, grid))
    arrays = []
    for i, (name, data) in enumerate(layers.items(), 1):
        band = out.GetRasterBand(i)
        reread = values(out, i)
        require(band.GetDescription() == name and np.array_equal(np.isfinite(reread), valid)
                and np.array_equal(reread[valid], data[valid]))
        arrays.append(reread)
    return arrays
