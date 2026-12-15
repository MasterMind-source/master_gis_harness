"""Create deterministic roads for the native D04 handoff."""
import sys
from pathlib import Path

from osgeo import ogr, osr

ogr.UseExceptions()
root = Path(sys.argv[1])
for name, epsg, x, y, step in (
    ("metric", 26918, 500000, 4500000, 10),
    ("geographic", 4326, -75, 40, 0.001),
):
    reference = osr.SpatialReference()
    reference.ImportFromEPSG(epsg)
    with ogr.GetDriverByName("GPKG").CreateDataSource(str(root / f"{name}.gpkg")) as dataset:
        layer = dataset.CreateLayer("roads", reference, ogr.wkbLineString)
        for field in ("source_id", "road_level", "travel_dir"):
            layer.CreateField(ogr.FieldDefn(field, ogr.OFTString))
        for i, start in enumerate((0, 1, 4)):
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField("source_id", f"road-{i}")
            feature.SetField("road_level", "0")
            feature.SetField("travel_dir", "FWD")
            line = ogr.Geometry(ogr.wkbLineString)
            line.AddPoint_2D(x + start * step, y)
            line.AddPoint_2D(x + (start + 1) * step, y)
            feature.SetGeometry(line)
            layer.CreateFeature(feature)
