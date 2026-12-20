"""Generate small, deterministic spatial inputs for the Phase 3 acceptance runs."""
from pathlib import Path
import sys

import numpy as np


def engineering(root):
    from osgeo import gdal, ogr, osr

    gdal.UseExceptions()
    ogr.UseExceptions()
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(32654)
    raster = gdal.GetDriverByName("GTiff").Create(str(root / "values.tif"), 8, 4, 1, gdal.GDT_Int16)
    raster.SetGeoTransform((500000, 10, 0, 40, 0, -10))
    raster.SetProjection(crs.ExportToWkt())
    raster.GetRasterBand(1).SetNoDataValue(-9999)
    raster.GetRasterBand(1).WriteArray(np.tile([2, 2, 2, 2, 8, 8, 8, 8], (4, 1)))
    raster = None
    zones = ogr.GetDriverByName("GPKG").CreateDataSource(str(root / "dirty-zones.gpkg"))
    layer = zones.CreateLayer("zones", crs, ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn("zone", ogr.OFTString))
    rings = {
        "west": "500000 0,500040 40,500000 40,500040 0,500000 0",
        "east": "500040 0,500080 0,500080 40,500040 40,500040 0",
    }
    for name, ring in rings.items():
        feature = ogr.Feature(layer.GetLayerDefn())
        feature.SetField("zone", name)
        feature.SetGeometry(ogr.CreateGeometryFromWkt(f"POLYGON (({ring}))"))
        layer.CreateFeature(feature)
    zones = None


def research(root):
    from scipy.io import netcdf_file

    for year, region, lat, base in [(2024, "north", 42, 280), (2025, "south", 32, 300)]:
        with netcdf_file(str(root / f"temperature-{year}-{region}.nc"), "w") as cube:
            cube.Conventions = "CF-1.8"
            for name, values, units, axis in (
                ("time", [0, 10, 20, 30, 40, 50], f"days since {year}-01-01 00:00:00", "T"),
                ("lat", [lat, lat - 1], "degrees_north", "Y"),
                ("lon", [100, 101, 102], "degrees_east", "X"),
            ):
                cube.createDimension(name, len(values))
                coord = cube.createVariable(name, "d", (name,))
                coord.units = units
                coord.axis = axis
                coord[:] = values
            temperature = cube.createVariable("temperature", "f", ("time", "lat", "lon"))
            temperature.standard_name = "air_temperature"
            temperature.units = "K"
            temperature[:] = base + 2 * np.arange(6)[:, None, None] + np.arange(6).reshape(2, 3)
            quality = cube.createVariable("quality", "h", temperature.dimensions)
            quality[:] = 1



if __name__ == "__main__":
    if sys.argv[1] == "--research":
        research(Path("/output"))
    else:
        engineering(Path(sys.argv[1]))
