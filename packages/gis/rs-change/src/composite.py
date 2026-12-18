"""Nearest-neighbour red/NIR alignment to epoch one, NDVI and binary transitions."""
import json
import sys

import numpy as np
from osgeo import gdal

sys.path.insert(0, '/app')
from grid import area, job, options, publish, read, require, same, values

a, b, mask, declaration = job['inputs']
with open(declaration) as stream:
    require(json.load(stream) == dict(red=1, nir=2, resampling='nearest'))
before, after, coverage = read(a, 2), read(b, 2), read(mask, 1)
threshold = options['threshold']
require(set(options) == {'threshold'} and type(threshold) in (float, int) and -1 <= threshold <= 1
        and same(before, coverage))
include = values(coverage)
require(np.isin(include[np.isfinite(include)], [0, 1, 255]).all())


def aligned(grid, index):
    data = values(grid, index)
    if same(grid, before):
        return data
    def memory(template):
        ds = gdal.GetDriverByName('MEM').Create('', template.RasterXSize, template.RasterYSize, 1, gdal.GDT_Float64)
        ds.SetSpatialRef(template.GetSpatialRef())
        ds.SetGeoTransform(template.GetGeoTransform())
        ds.GetRasterBand(1).SetNoDataValue(float('nan'))
        return ds
    source, destination = memory(grid), memory(before)
    source.GetRasterBand(1).WriteArray(data)
    destination.GetRasterBand(1).Fill(float('nan'))
    gdal.ReprojectImage(source, destination, None, None, gdal.GRA_NearestNeighbour)
    return destination.ReadAsArray()


def ndvi(grid):
    red, nir = aligned(grid, 1), aligned(grid, 2)
    return np.divide(nir-red, nir+red, out=np.full(red.shape, np.nan),
                     where=(red >= 0) & (nir >= 0) & (nir+red > 0))


first, second = ndvi(before), ndvi(after)
valid = (include == 1) & np.isfinite(first) & np.isfinite(second)
classes = 2*(first >= threshold) + (second >= threshold)
_, _, _, transition = publish(before, dict(beforeNDVI=first, afterNDVI=second, delta=second-first,
                                           transition=classes), valid)
counts = np.bincount(transition[valid].astype(int), minlength=4).tolist()
print(json.dumps(dict(validCells=sum(counts), pixelAreaM2=area(before), threshold=threshold,
                      lowLow=counts[0], lowHigh=counts[1], highLow=counts[2], highHigh=counts[3])))
