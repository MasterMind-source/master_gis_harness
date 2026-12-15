"""Deterministic offline raster inputs for Step 13 acceptance."""
import sys
from pathlib import Path

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")
gdal.SetConfigOption("GDAL_TIFF_INTERNAL_MASK", "YES")


def raster(path, values, dtype, transform=(712000, 30, 0, 3982560, 0, -30),
           nodata=None, unit="", mask=False, descriptions=()):
    bands = np.atleast_3d(values) if values.ndim == 2 else values
    rows, cols, count = bands.shape
    with gdal.GetDriverByName("GTiff").Create(str(path), cols, rows, count, dtype) as ds:
        ds.SetGeoTransform(transform)
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(32617)
        ds.SetSpatialRef(srs)
        ds.SetMetadataItem("AREA_OR_POINT", "Area")
        for index in range(count):
            band = ds.GetRasterBand(index + 1)
            band.WriteArray(bands[:, :, index])
            band.SetUnitType(unit)
            if descriptions:
                band.SetDescription(descriptions[index])
            if nodata is not None:
                band.SetNoDataValue(nodata)
        if mask:
            ds.CreateMaskBand(gdal.GMF_PER_DATASET)
            ds.GetRasterBand(1).GetMaskBand().Fill(255)


def gpu_fixtures(assets):
    scene = np.random.default_rng(13).integers(100, 5000, (32, 32), dtype=np.uint16)
    raster(assets / "scene.tif", scene, gdal.GDT_UInt16, nodata=0, unit="DN", mask=True)
    raster(assets / "template.tif", scene[9:14, 12:17], gdal.GDT_UInt16, nodata=0, unit="DN", mask=True)
    raster(assets / "bad-template.tif", np.ones((5, 5)), gdal.GDT_UInt16, nodata=0, unit="DN", mask=True)
    ndvi = np.where(np.indices((32, 32))[1] < 16, 0.2, 0.6)
    raster(assets / "before.tif", ndvi, gdal.GDT_Float32, unit="1")
    raster(assets / "after.tif", ndvi + 0.25, gdal.GDT_Float32, unit="1")
    raster(assets / "qa.tif", np.ones((32, 32)), gdal.GDT_Byte)
    raster(assets / "bad-qa.tif", np.full((32, 32), 3), gdal.GDT_Byte)
    raster(assets / "class.tif", np.where(ndvi < 0.4, 1, 2), gdal.GDT_Byte)
    raster(assets / "bad-class.tif", np.full((32, 32), 3), gdal.GDT_Byte)


if __name__ == "__main__":
    gpu_fixtures(Path(sys.argv[1]))
