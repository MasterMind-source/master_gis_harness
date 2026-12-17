"""Read the workbench outputs independently of the plugins that published them."""

from collections import Counter, deque
import hashlib
import json
from pathlib import Path
import sys
from zipfile import ZipFile

import numpy as np
from osgeo import gdal, ogr, osr
from PIL import Image

gdal.UseExceptions()
case, source = map(Path, sys.argv[1:])
workspace = case / "workspace"
results = json.loads((case / "results.json").read_text())
dem = gdal.Open(str(source))
values = dem.ReadAsArray().astype("float64")
proof = {}
expected_cases = {
    "terrain.derive",
    "terrain-crs-refusal",
    "gis_ext_gdal_ogr.run",
    "spatial.interpolate",
    "terrain.surface_model",
    "terrain.visibility",
    "raster.zonal_statistics",
    "map.create_style",
    "map.produce",
    "map-legacy-style",
    "map-style-refusal",
    "map.export_layout",
    "gis.delivery.export",
    "map.compliance_check",
    "hydro.flood_scenario",
    "flow-crs-refusal",
    "flow-raleigh-full-refusal",
    "hydro.terrainflow",
    "hydro.watershed",
    "gis-data-preview",
}
assert set(results) == expected_cases, (
    sorted(expected_cases - results.keys()),
    sorted(results.keys() - expected_cases),
)
assert all(row["status"] == "PASS" for row in results.values())
refusals = {
    "terrain-crs-refusal": ("CRS", "geographic-slope.tif"),
    "map-style-refusal": ("STYLE", "invalid-style.png"),
    "flow-crs-refusal": ("CRS", "flow-geographic"),
    "flow-raleigh-full-refusal": ("UNRESOLVED_FLOW", "flow-full"),
}
for key, (message, output) in refusals.items():
    refusal = results[key]["result"]
    assert refusal["isError"] and message in json.dumps(refusal["content"])
    assert not (workspace / output).exists()
proof["refusals"] = {
    key: {"reason": reason, "outputAbsent": output}
    for key, (reason, output) in refusals.items()
}
proof["toolCases"] = {"passed": len(results), "expected": len(expected_cases)}
hashes = {}
for record in results.values():
    value = record.get("result", {}).get("value") or {}
    for output in [
        value.get("output"),
        value.get("report"),
        *(value.get("outputs") or {}).values(),
        *(value.get("artifacts") or {}).values(),
    ]:
        if isinstance(output, dict) and output.get("path") and output.get("sha256"):
            path = workspace / output["path"]
            with path.open("rb") as artifact:
                digest = hashlib.file_digest(artifact, "sha256").hexdigest()
            assert digest == output["sha256"], path
            hashes[output["path"]] = digest
assert hashes
proof["receiptArtifactSha256"] = hashes

if results.get("terrain.derive", {}).get("status") == "PASS":
    slope = gdal.Open(str(workspace / "slope.tif"))
    ref = gdal.DEMProcessing(
        "", dem, "slope", format="MEM", alg="Horn", computeEdges=False, scale=1
    )
    expected, measured = ref.ReadAsArray(), slope.ReadAsArray()
    canonical = osr.SpatialReference()
    canonical.ImportFromEPSG(26918)
    assert slope.GetSpatialRef().IsSame(canonical)
    assert slope.GetGeoTransform() == dem.GetGeoTransform()
    np.testing.assert_allclose(measured, expected, rtol=0, atol=1e-6)
    assert np.count_nonzero(measured != -9999) == 8836
    assert not (workspace / "geographic-slope.tif").exists()
    proof["terrain.derive"] = {
        "status": "PASS",
        "pixelComparison": int(measured.size),
        "validPixels": 8836,
        "crs": "EPSG:26918",
        "maxErrorDeg": float(np.abs(measured - expected).max()),
    }

if results.get("map.produce", {}).get("status") == "PASS":
    for image in ("thematic.png", "legacy-map.png"):
        with Image.open(workspace / image) as map_image:
            assert map_image.size == (1260, 840)
            pixels = Counter(
                map_image.convert("RGB").crop((50, 165, 865, 700)).getdata()
            )
        counts = {
            code: pixels[tuple(bytes.fromhex(code))] for code in ("13537b", "d2924b")
        }
        assert min(counts.values()) > 20000, (image, counts)
        proof[image] = {
            "status": "PASS",
            "dimensions": [1260, 840],
            "rasterClassPixelCounts": counts,
        }
    assert (
        results["map-style-refusal"]["status"] == "PASS"
        and not (workspace / "invalid-style.png").exists()
    )

if results.get("hydro.flood_scenario", {}).get("status") == "PASS":
    receipt = results["hydro.flood_scenario"]["result"]["value"]
    row, col = (receipt["scenario"][i] for i in ("row", "column"))
    level = receipt["scenario"]["targetWaterLevel"]
    below = values < level
    mask = np.zeros(values.shape, dtype=bool)
    walk = deque([(row, col)])
    mask[row, col] = True
    while walk:
        y, x = walk.popleft()
        for yy in range(max(0, y - 1), min(y + 2, mask.shape[0])):
            for xx in range(max(0, x - 1), min(x + 2, mask.shape[1])):
                if below[yy, xx] and not mask[yy, xx]:
                    mask[yy, xx] = True
                    walk.append((yy, xx))
    got_mask = gdal.Open(str(workspace / "flood/wet-mask.tif")).ReadAsArray()
    got_depth = gdal.Open(str(workspace / "flood/depth.tif")).ReadAsArray()
    np.testing.assert_array_equal(got_mask, mask)
    np.testing.assert_allclose(got_depth[mask], level - values[mask], rtol=0, atol=1e-5)
    assert np.all(got_depth[~mask] == -9999)
    proof["hydro.flood_scenario"] = {
        "status": "PASS",
        "wetCells": int(mask.sum()),
        "areaM2": int(mask.sum()) * 100,
        "maxDepthM": float(got_depth[mask].max()),
        "boundaryTruncated": receipt["qc"]["boundaryTruncated"],
    }

if results.get("hydro.terrainflow", {}).get("status") == "PASS":
    flow = gdal.Open(str(workspace / "flow/direction.tif"))
    direction = flow.ReadAsArray()
    got = gdal.Open(str(workspace / "flow/accumulation.tif")).ReadAsArray()
    offsets = {
        64: (-1, 0),
        128: (-1, 1),
        1: (0, 1),
        2: (1, 1),
        4: (1, 0),
        8: (1, -1),
        16: (0, -1),
        32: (-1, -1),
    }
    nodes = set(map(tuple, np.argwhere(direction != 255)))
    upstream = {node: [] for node in nodes}
    downstream = {}
    assert flow.GetGeoTransform() == dem.GetGeoTransform()
    for row, col in nodes:
        code = int(direction[row, col])
        if code:
            dy, dx = offsets[code]
            target = row + dy, col + dx
            upstream[target].append((row, col))
            downstream[row, col] = target
    pending = {node: len(incoming) for node, incoming in upstream.items()}
    walk = deque(node for node, count in pending.items() if count == 0)
    accumulation = {node: 1 for node in nodes}
    visited = 0
    while walk:
        node = walk.popleft()
        visited += 1
        target = downstream.get(node)
        if target is not None:
            pending[target] -= 1
            accumulation[target] += accumulation[node]
            if pending[target] == 0:
                walk.append(target)
    assert visited == len(nodes) == 48 * 48
    assert all(int(got[node]) == count for node, count in accumulation.items())
    assert (
        not (workspace / "flow-geographic").exists()
        and not (workspace / "flow-full").exists()
    )
    proof["hydro.terrainflow"] = {
        "status": "PASS",
        "accumulationCellsVerified": visited,
        "terminalCells": len(nodes) - len(downstream),
        "largestAccumulation": max(accumulation.values()),
    }
    if results.get("hydro.watershed", {}).get("status") == "PASS":
        value = results["hydro.watershed"]["result"]["value"]
        outlet = value["snappedOutlet"]["row"], value["snappedOutlet"]["column"]
        walk = deque([outlet])
        basin = {outlet}
        while walk:
            for node in upstream[walk.popleft()]:
                if node not in basin:
                    basin.add(node)
                    walk.append(node)
        readback = gdal.Open(
            str(workspace / value["artifacts"]["basinMask"]["path"])
        ).ReadAsArray()
        assert set(map(tuple, np.argwhere(readback == 1))) == basin
        assert abs(value["area"]["polygonAreaM2"] - len(basin) * 100) < 1e-6
        with ogr.Open(
            str(workspace / value["artifacts"]["geopackage"]["path"])
        ) as vector:
            layers = {}
            for layer in vector:
                features = list(layer)
                layers[layer.GetName()] = len(features)
                if ogr.GT_Flatten(layer.GetGeomType()) in (
                    ogr.wkbPolygon,
                    ogr.wkbMultiPolygon,
                ):
                    assert (
                        features
                        and abs(
                            sum(f.GetGeometryRef().GetArea() for f in features)
                            - len(basin) * 100
                        )
                        < 1e-6
                    )
                    break
            else:
                raise AssertionError("Missing watershed polygon")
        proof["hydro.watershed"] = {
            "status": "PASS",
            "basinCells": len(basin),
            "polygonAreaM2": len(basin) * 100,
            "checkedVectorLayers": layers,
        }

if results.get("gis.delivery.export", {}).get("status") == "PASS":
    with ZipFile(workspace / "raleigh-delivery.zip") as bundle:
        assert bundle.testzip() is None
        manifest = json.loads(bundle.read("manifest.json"))
        assert len(manifest["entries"]) == 4
        for row in manifest["entries"]:
            data = bundle.read(row["packagePath"])
            assert row["sizeBytes"] == len(data)
            assert row["sha256"] == hashlib.sha256(data).hexdigest()
        expected_members = {
            "map/map.png": "tile-layout.png",
            "data/zones.gpkg": "tiles.gpkg",
            "data/zonal-statistics.json": "zone-stats.json",
            "map/style.json": "elevation-style.json",
        }
        assert set(bundle.namelist()) == {*expected_members, "manifest.json"}
        for member, filename in expected_members.items():
            assert bundle.read(member) == (workspace / filename).read_bytes()
        with Image.open(workspace / "tile-layout.png") as image:
            layout_size = list(image.size)
            assert image.format == "PNG"
            image.verify()
        proof["gis.delivery.export"] = {
            "status": "PASS",
            "entries": bundle.namelist(),
            "layoutDimensions": layout_size,
        }

if results.get("spatial.interpolate", {}).get("status") == "PASS":
    receipt = results["spatial.interpolate"]["result"]["value"]
    grid = gdal.Open(str(workspace / receipt["prediction"]))
    estimate = grid.ReadAsArray()
    assert grid.GetGeoTransform() == dem.GetGeoTransform()
    for y in (12, 36, 60, 84):
        for x in (12, 36, 60, 84):
            assert abs(estimate[y, x] - values[y, x]) < 1e-9, (y, x)
    assert (
        int(np.count_nonzero(grid.GetRasterBand(1).GetMaskBand().ReadAsArray()))
        == receipt["validCells"]
        == 5329
    )
    proof["spatial.interpolate"] = {
        "status": "PASS",
        "exactSampleLocations": 16,
        "insideHullPixels": receipt["validCells"],
        "crossValidationCoverage": receipt["coverage"],
    }

(case / "independent-qc.json").write_text(json.dumps(proof, indent=2) + "\n")
print(json.dumps(proof, indent=2))
