"""Derive an interactive web copy within the native map's serialization limit."""

from pathlib import Path
import hashlib
import json
from osgeo import ogr

ogr.UseExceptions()
root = Path.cwd()
base = root / "workspace/nyc-review-layers.gpkg"
target = root / "workspace/nyc-review-web-layers.gpkg"
assert not target.exists()
src = ogr.Open(str(base), 0)
driver = ogr.GetDriverByName("GPKG")
out = driver.CreateDataSource(str(target))
order = (
    "nyc_boroughs_context",
    "pfirm_context_simplified",
    "exact",
    "added_25m",
    "added_50m",
)
counts = {}
area_limit = 3000
tolerance = 135
vertices = 0
for name in order:
    layer = src.GetLayerByName(name)
    shape = layer.GetGeomType()
    target_layer = out.CreateLayer(name, layer.GetSpatialRef(), shape)
    fields = (
        ("borough",)
        if name == "nyc_boroughs_context"
        else ("vintage",)
        if name == "pfirm_context_simplified"
        else (
            "row_id",
            "borough",
            "complex_id",
            "complex_name",
            "entrance_type",
            "entry_allowed",
            "exit_allowed",
        )
    )
    for key in fields:
        target_layer.CreateField(ogr.FieldDefn(key, ogr.OFTString))
    target_layer.StartTransaction()
    for feature in layer:
        copied = ogr.Feature(target_layer.GetLayerDefn())
        geom = feature.GetGeometryRef().Clone()
        if ogr.GT_Flatten(shape) == ogr.wkbMultiPolygon:
            geom = ogr.ForceToMultiPolygon(
                geom.SimplifyPreserveTopology(tolerance).SetPrecision(1)
            )
            smaller = ogr.Geometry(ogr.wkbMultiPolygon)
            for i in range(geom.GetGeometryCount()):
                part = geom.GetGeometryRef(i)
                if part.GetArea() < area_limit:
                    continue
                small = part
                for j in range(small.GetGeometryCount()):
                    vertices += small.GetGeometryRef(j).GetPointCount()
                smaller.AddGeometry(small)
            assert smaller.IsValid()
            geom = smaller
        copied.SetGeometry(geom)
        for key in fields:
            value = feature[key]
            if key == "vintage":
                value = "2015 PFIRM, web display only (135 m additional simplification, small polygons excluded)"
            copied.SetField(key, value)
        target_layer.CreateFeature(copied)
    target_layer.CommitTransaction()
    counts[name] = target_layer.GetFeatureCount()
out = None
assert vertices < 8500, vertices
render = ogr.Open(str(target), 0)
for name in order[2:]:
    original = {
        f["row_id"]: f.GetGeometryRef().Clone() for f in src.GetLayerByName(name)
    }
    final = {
        f["row_id"]: f.GetGeometryRef().Clone() for f in render.GetLayerByName(name)
    }
    assert original.keys() == final.keys() and all(
        original[k].Equals(final[k]) for k in final
    )
summary = {
    "file": target.name,
    "derivedFrom": base.name,
    "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
    "geometry": "Simplified display context; unchanged entrance rows and coordinates",
    "displayCoordinatePrecisionMetres": 1,
    "additionalToleranceMetres": tolerance,
    "minimumContextPolygonAreaSquareMetres": area_limit,
    "contextVertices": vertices,
    "layerCounts": counts,
}
(root / "evidence/web-layer-derivation.json").write_text(
    json.dumps(summary, indent=2) + "\n"
)
print(json.dumps(summary))
