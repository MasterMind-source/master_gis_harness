"""Normalize public source snapshots and preserve source IDs in audit inputs."""

from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import sys
from osgeo import ogr, osr

ogr.UseExceptions()
root = Path.cwd()
downloads = Path(sys.argv[1])
sources = [
    item
    for item in json.loads(Path(sys.argv[2]).read_text())["datasets"]
    if item["file"].startswith("nyc/")
]
workspace = root / "workspace"
(workspace / "inputs").mkdir(exist_ok=True)


def read(name):
    return json.loads((downloads / name).read_text())


def crs(code):
    ref = osr.SpatialReference()
    ref.ImportFromEPSG(code)
    ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return ref


wgs = crs(4326)
metric = crs(26918)
transform = osr.CoordinateTransformation(wgs, metric)


def write_gpkg(path, name, srs, geometry_type, fields, records):
    assert not path.exists(), path
    ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(path))
    layer = ds.CreateLayer(name, srs, geometry_type)
    for field, kind in fields:
        layer.CreateField(ogr.FieldDefn(field, kind))
    layer.StartTransaction()
    for props, geom in records:
        feature = ogr.Feature(layer.GetLayerDefn())
        for key, value in props.items():
            if value is not None:
                feature.SetField(key, value)
        feature.SetGeometry(geom)
        layer.CreateFeature(feature)
    layer.CommitTransaction()
    ds = None
    reopened = ogr.Open(str(path), 0)
    check = reopened.GetLayerByName(name).GetFeatureCount()
    assert check == len(records), (path, check)


def hash_file(path):
    return hashlib.file_digest(path.open("rb"), "sha256").hexdigest()


def polygon_parts(g):
    kind = ogr.GT_Flatten(g.GetGeometryType())
    if kind == ogr.wkbPolygon:
        return [g.Clone()]
    if kind in (ogr.wkbMultiPolygon, ogr.wkbGeometryCollection):
        return [
            p
            for index in range(g.GetGeometryCount())
            for p in polygon_parts(g.GetGeometryRef(index))
        ]
    return []


def normalized(g):
    g.FlattenTo2D()
    g.Transform(transform)
    repaired = not g.IsValid()
    if repaired:
        g = g.MakeValid()
    result = ogr.Geometry(ogr.wkbMultiPolygon)
    for part in polygon_parts(g):
        if part.GetArea() > 0:
            result.AddGeometry(part)
    assert result.IsValid() and not result.IsEmpty()
    return result, repaired


def fields(names, integer_names=()):
    return [(n, ogr.OFTInteger if n in integer_names else ogr.OFTString) for n in names]


entrances = read("mta-entrances-2024.json")
assert len(entrances) < 5000
borough_names = {
    "B": "Brooklyn",
    "Bx": "Bronx",
    "M": "Manhattan",
    "Q": "Queens",
    "SI": "Staten Island",
}
entrance_rows = []
missing = []
for row in entrances:
    coord = (row.get("entrance_georeference") or {}).get("coordinates")
    if not coord or len(coord) != 2 or not all(math.isfinite(c) for c in coord):
        missing.append(row.get("station_id"))
        continue
    lon, lat = coord
    assert -74.30 < lon < -73.65 and 40.47 < lat < 40.95
    assert (
        abs(lon - float(row["entrance_longitude"])) < 1e-7
        and abs(lat - float(row["entrance_latitude"])) < 1e-7
    )
    row_id = (
        "mta-"
        + hashlib.sha256(
            json.dumps(row, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()[:20]
    )
    props = {
        "row_id": row_id,
        "borough": borough_names[row["borough"]],
        "complex_id": row["complex_id"],
        "complex_name": row["stop_name"],
        "station_id": row["station_id"],
        "division": row["division"],
        "routes": row.get("daytime_routes", ""),
        "entrance_type": row["entrance_type"],
        "entry_allowed": row["entry_allowed"],
        "exit_allowed": row["exit_allowed"],
    }
    point = ogr.Geometry(ogr.wkbPoint)
    point.AddPoint_2D(lon, lat)
    entrance_rows.append((props, point))

assert len({v["row_id"] for v, _ in entrance_rows}) == len(entrance_rows)
entrance_rows.sort(key=lambda item: item[0]["row_id"])
point_fields = fields(entrance_rows[0][0])
points = []
for props, raw_point in entrance_rows:
    point = raw_point.Clone()
    point.Transform(transform)
    points.append((props, point))
write_gpkg(
    workspace / "inputs/entrances-utm.gpkg",
    "entrances",
    metric,
    ogr.wkbPoint,
    point_fields,
    points,
)
write_gpkg(
    workspace / "inputs/entrances-wgs84.gpkg",
    "entrances",
    wgs,
    ogr.wkbPoint,
    point_fields,
    entrance_rows,
)
for radius in (25, 50):
    circles = [(props, point.Buffer(radius, 36)) for props, point in points]
    write_gpkg(
        workspace / f"inputs/entrances-{radius}m.gpkg",
        "entrance_buffers",
        metric,
        ogr.wkbPolygon,
        point_fields,
        circles,
    )

flood = read("pfirm-complete.geojson")["features"]
assert sorted(f["properties"]["OBJECTID"] for f in flood) == sorted(
    read("pfirm-objectids.json")["objectIds"]
)
flood_rows = []
repairs = []
for item in flood:
    props = item["properties"]
    assert props["SFHA_TF"] == "T"
    geom, fix = normalized(ogr.CreateGeometryFromJson(json.dumps(item["geometry"])))
    if fix:
        repairs.append(props["OBJECTID"])
    flood_rows.append(
        ({"source_oid": props["OBJECTID"], "zone": props["FLD_ZONE"]}, geom)
    )
write_gpkg(
    workspace / "inputs/floodplain-utm.gpkg",
    "floodplain",
    metric,
    ogr.wkbMultiPolygon,
    fields(["source_oid", "zone"], ["source_oid"]),
    flood_rows,
)

borough_rows = []
for item in read("nyc-boroughs.geojson")["features"]:
    geom, _ = normalized(ogr.CreateGeometryFromJson(json.dumps(item["geometry"])))
    borough_rows.append(({"borough": item["properties"]["boroname"]}, geom))
write_gpkg(
    workspace / "inputs/boroughs-utm.gpkg",
    "boroughs",
    metric,
    ogr.wkbMultiPolygon,
    fields(["borough"]),
    borough_rows,
)

intake = {
    "downloadedLocalDate": sources[0]["downloadedLocalDate"],
    "sources": sources,
    "sourceRows": len(entrances),
    "usableRows": len(points),
    "missingCoordinateRows": len(missing),
    "identicalDuplicateSourceRows": len(entrances)
    - len({json.dumps(r, sort_keys=True) for r in entrances}),
    "coincidentRowsBeyondFirst": len(points)
    - len({(p["complex_id"], *g.GetPoint_2D()) for p, g in points}),
    "complexes": len({p["complex_id"] for p, g in points}),
    "statenIslandRailwayRows": sum(p["division"] == "SIR" for p, g in points),
    "sourceBoroughCounts": dict(Counter(p["borough"] for p, g in points)),
    "floodFeatures": len(flood_rows),
    "zoneCounts": dict(Counter(p["zone"] for p, g in flood_rows)),
    "floodGeometryRepairs": repairs,
    "analysisCrs": "EPSG:26918 NAD83 / UTM zone 18N, metres",
    "analysisUnits": "One dated MTA source record per row_id, station complexes deduplicated by complex_id; includes MTA Staten Island Railway. Compare counts and denominators, do not count polygon matches as entrance records.",
    "method": "intersects includes touching. Baseline uses entered geographic points reprojected to metric CRS. Follow-ups use 25 m and 50 m circles, 144 segments; buffer bands are sensitivity tests. Borough comes from MTA; NYC Planning geometry is cartographic context.",
    "scope": "2015 preliminary 1% annual chance floodplain and MTA 2024 snapshot; screen for site verification only. No elevation, drainage, barriers, current inspection state, road distance, or operating action.",
}
(root / "evidence/intake.json").write_text(
    json.dumps(intake, ensure_ascii=False, indent=2) + "\n"
)
print(
    json.dumps(
        {
            k: intake[k]
            for k in (
                "sourceRows",
                "usableRows",
                "missingCoordinateRows",
                "coincidentRowsBeyondFirst",
                "complexes",
                "statenIslandRailwayRows",
                "sourceBoroughCounts",
                "floodFeatures",
                "floodGeometryRepairs",
            )
        }
    )
)
