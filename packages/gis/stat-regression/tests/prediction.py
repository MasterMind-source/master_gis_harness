"""Write a Float32 prediction fixture independently of the regression worker."""
import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
root = Path(sys.argv[1])
assets = root / "assets"
validation = json.loads((assets / "validation.json").read_text())
params = json.loads((root / "runs/model/coefficients.json").read_text())
intercept, slope = [c["estimate"] for c in params["coefficients"]]
crs = osr.SpatialReference()
crs.ImportFromWkt(validation["raster_crs_wkt"])
nodata = -9999.
if len(sys.argv) == 4:
    with gdal.Open(sys.argv[2]) as image, gdal.Open(sys.argv[3]) as mask:
        assert image.GetGeoTransform() == mask.GetGeoTransform() == tuple(validation["transform"])
        red = image.GetRasterBand(3).ReadAsArray().astype(float)
        nir = image.GetRasterBand(4).ReadAsArray().astype(float)
        water = mask.GetRasterBand(1).ReadAsArray() == 1
        selected = water & (red > 0) & (nir >= 0)
        values = np.full(red.shape, nodata, np.float32)
        values[selected] = intercept + slope * (nir[selected] / red[selected])
        print(json.dumps(dict(water=int(water.sum()), valid=int(selected.sum()),
                              negative=int((water & (nir < 0)).sum()))))
else:
    values = np.full((2, 5), nodata, np.float32)
    for row in validation["records"]:
        bands = {b["band"]: b["value"] for b in row["bands"]}
        values[row["row"], row["col"]] = intercept + slope * (bands[4] / bands[3])

height, width = values.shape
with gdal.GetDriverByName("GTiff").Create(str(assets / "prediction.tif"), width, height, 1, gdal.GDT_Float32) as dst:
    dst.SetGeoTransform(validation["transform"])
    dst.SetSpatialRef(crs)
    band = dst.GetRasterBand(1)
    band.SetUnitType(validation["parameters"]["measuredUnit"])
    band.SetNoDataValue(nodata)
    band.WriteArray(values)
