"""Create the small projected raster and polygon fixture used by native tests."""
import sys
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()


def srs():
    value = osr.SpatialReference()
    value.ImportFromEPSG(3857)
    return value


def raster(path):
    ds = gdal.GetDriverByName("GTiff").Create(str(path), 2, 2, 1, gdal.GDT_Float64)
    ds.SetGeoTransform((0, 1, 0, 2, 0, -1))
    ds.SetProjection(srs().ExportToWkt())
    band = ds.GetRasterBand(1)
    band.SetNoDataValue(-9999)
    band.WriteArray(np.asarray([[1, 2], [3, -9999]], dtype=np.float64))
    band.FlushCache()
    ds.FlushCache()
    ds = None


def zones(path):
    ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(path))
    layer = ds.CreateLayer("zones", srs=srs(), geom_type=ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn("zone_id", ogr.OFTString))
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((0, 1), (1.5, 1), (1.5, 2), (0, 2), (0, 1)):
        ring.AddPoint_2D(x, y)
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetField("zone_id", "zone-a")
    feature.SetGeometry(polygon)
    layer.CreateFeature(feature)
    ds = None


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    raster(root / "input.tif")
    zones(root / "zones.gpkg")
