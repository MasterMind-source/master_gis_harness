"""Independent GDAL controls and offline regression tests."""
from dataclasses import replace
from itertools import combinations, product
import json
from math import dist, hypot
from pathlib import Path
import tempfile
import unittest

import numpy as np
from osgeo import gdal, osr
from shapely import Point, Polygon, box
from shapely.geometry import mapping, shape

from gis_geoai_kit.evaluate import evaluate, read_detections
from gis_geoai_kit.projection import Affine, Projection
from gis_geoai_kit.split import assert_isolated, spatial_block_split
from gis_geoai_kit.stitch import Detection, polygon_nms, stitch
from gis_geoai_kit.tiling import tiles, window

osr.UseExceptions()
GT = (500120.75, 1.7, 0.65, 3456000.25, 0.48, -1.25)
GRID = Affine(*GT)


def reference(epsg):
    sr = osr.SpatialReference()
    sr.ImportFromEPSG(epsg)
    sr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return sr


def control_report():
    """Use hard-coded pixel controls, GDAL and OSR independent of the kit."""
    a = window(GRID, 11, 23, 100, 80, (3, 5, 7, 9))
    b = window(GRID, 111, 23, 100, 80, (6, 8, 4, 1))
    controls = [(11, 23), (37.25, 75.5), (110.75, 102.75), (111, 103)]
    truth = Polygon([(90, 50), (132, 50), (125, 80), (97, 80)])
    detections = [
        Detection("tree", 0.96, Polygon([(82, 32), (103, 32), (103, 62), (89, 62)]), a),
        Detection("tree", 0.85, Polygon([(6, 35), (27, 35), (20, 65), (6, 65)]), b),
        Detection("tree", 0.4, truth, window(GRID, 0, 0, 200, 100)),
        Detection("roof", 0.8, truth, window(GRID, 0, 0, 200, 100)),
        Detection("pad", 1, box(0, 0, 3, 5), a),
    ]
    objects = stitch(detections)
    if [(d.label, d.score) for d in objects] != [("tree", 0.96), ("roof", 0.8)]:
        raise AssertionError("Seam merge or class-aware suppression failed")
    errors = {"stitch_px": objects[0].geometry.hausdorff_distance(truth)}
    for epsg in (4326, 3857):
        projector = Projection(a.affine, 32650, epsg)
        full = Projection(GRID, 32650, epsg)
        source, target = reference(32650), reference(epsg)
        fwd = osr.CoordinateTransformation(source, target)
        rev = osr.CoordinateTransformation(target, source)
        for center in (False, True):
            delta = 0.5 if center else 0
            values = []
            for x, y in controls:
                expected = gdal.ApplyGeoTransform(GT, x + delta, y + delta)
                target_pt = fwd.TransformPoint(*expected)[:2]
                actual = projector.forward(Point(x - 8, y - 18), center=center)
                back = projector.inverse(Point(target_pt), center=center)
                check = rev.TransformPoint(actual.x, actual.y)
                pixel = gdal.ApplyGeoTransform(gdal.InvGeoTransform(GT), *check[:2])
                values.extend([dist(pixel, (x + delta, y + delta)), back.distance(Point(x - 8, y - 18))])
            errors[f"{epsg}_{'center' if center else 'corner'}_px"] = max(values)
        expected_ring = Polygon([fwd.TransformPoint(*gdal.ApplyGeoTransform(GT, x, y))[:2]
                                 for x, y in truth.exterior.coords])
        errors[f"{epsg}_polygon_px"] = full.inverse(expected_ring).hausdorff_distance(objects[0].geometry)
        errors[f"{epsg}_box_px"] = full.inverse(projector.project_box(30, 30, 80, 60)).hausdorff_distance(
            box(38, 48, 88, 78))
        recovered, round_trip = [], []
        for d in detections[:2]:
            local = Projection(d.tile.affine, 32650, epsg)
            projected = local.forward(d.geometry)
            recovered.append(full.inverse(projected))
            round_trip.append(replace(d, geometry=local.inverse(projected)))
        final = stitch(round_trip + detections[2:])
        if len(final) != 2 or final[0].score != 0.96:
            raise AssertionError("Round-trip stitching or suppression failed")
        errors[f"{epsg}_round_trip_nms_px"] = final[0].geometry.hausdorff_distance(truth)
        errors[f"{epsg}_fragments_px"] = max(g.hausdorff_distance(truth.intersection(mask))
                                             for g, mask in zip(recovered, [box(0, 0, 111, 120), box(111, 0, 211, 120)]))
    return dict(gdal=gdal.VersionInfo(), source="EPSG:32650", targets=[4326, 3857], affine=GT,
                padding=[a.padding, b.padding], controls=controls, polygon=list(truth.exterior.coords),
                errors=errors, max_error_px=max(errors.values()), threshold_px=0.5)


def split_report():
    rows = [dict(id=i, image_id=scene, geometry=mapping(box(i * 100 + 10, 10, i * 100 + 90, 90)))
            for scene in ("optical", "sar") for i in range(-3, 9)]
    for i, footprint in enumerate((box(94, 20, 98, 30), box(90, 20, 111, 40), box(50, 95, 55, 96))):
        rows.append(dict(image_id="edge", id=i, geometry=mapping(footprint)))
    plan = spatial_block_split(rows, crs=32650, block_size=100, buffer=20, seed=42)
    groups = ["train", "val", "test"]
    distances = {f"{a}/{b}": min(shape(x["geometry"]).distance(shape(y["geometry"]))
                                 for x, y in product(plan[a], plan[b])) for a, b in combinations(groups, 2)}
    return plan, distances


class KitTest(unittest.TestCase):
    def test_control(self):
        self.assertLess(control_report()["max_error_px"], 1e-6)

    def test_windows(self):
        data = np.arange(2 * 7 * 10).reshape((2, 7, 10))
        tile = window(GRID, 2, 1, 4, 3, (1, 2, 3, 4))
        out = tile.extract(data, -1)
        self.assertEqual(out.shape, (2, 9, 8))
        np.testing.assert_equal(out[:, 2:5, 1:5], data[:, 1:4, 2:6])
        x, y = gdal.ApplyGeoTransform(GT, 1, -1)
        self.assertEqual(tile.affine.gdal, (x, 1.7, 0.65, y, 0.48, -1.25))
        self.assertEqual(list(tiles(GRID, 10, 7, 6, 2))[-1].padding, (0, 0, 0, 3))
        with self.assertRaises(ValueError):
            Affine(0, 1, 1, 0, 1, 1)

    def test_split(self):
        plan, distances = split_report()
        self.assertEqual(len(plan["quarantine"]), 3)
        self.assertEqual(sum(len(plan[k]) for k in ("train", "val", "test")), 24)
        self.assertGreaterEqual(min(distances.values()), 20)
        self.assertEqual(json.loads(json.dumps(plan))["seed"], 42)
        plan["test"].append(plan["train"][0])
        with self.assertRaises(AssertionError):
            assert_isolated(plan)
        with self.assertRaises(ValueError):
            spatial_block_split([], crs=4326, block_size=100, buffer=20)

    def test_nms(self):
        first = Detection("a", 1, box(0, 0, 3, 3))
        half = Detection("a", 0.5, box(1, 0, 4, 3))
        overlap = Detection("a", 0.4, box(0.99, 0, 3.99, 3))
        self.assertEqual(polygon_nms([half, first, overlap]), [first, half])

    def test_scores(self):
        truth = Detection("a", 1, box(0, 0, 4, 4))
        offset = Detection("a", 0.9, box(1, 0, 5, 4))
        result = evaluate([offset], [truth], affine=GRID, crs=32650)
        self.assertEqual(result["mAP@0.50"], 1)
        self.assertAlmostEqual(result["mAP@0.50:0.95"], 0.3)
        self.assertEqual(result["center_px"], {"P50": 1, "P95": 1})
        self.assertAlmostEqual(result["center_m"]["P95"], hypot(1.7, 0.48))
        wrong = evaluate([Detection("b", 1, truth.geometry)], [truth], affine=GRID, crs=32650)
        self.assertEqual(wrong["confusion"], {"a": {"b": 1}})
        self.assertEqual(wrong["mAP@0.50"], 0)
        self.assertIsNone(wrong["center_px"]["P95"])

    def test_one_to_one(self):
        truth = Detection("a", 1, box(0, 0, 5, 5))
        duplicate = replace(truth, score=0.9)
        missed = Detection("b", 1, box(50, 50, 60, 60))
        scores = evaluate([truth, duplicate], [truth, missed], affine=GRID, crs=32650)
        self.assertEqual(scores["matched"], 1)
        self.assertEqual(scores["mAP@0.50:0.95"], 0.5)
        self.assertEqual(scores["confusion"], {"a": {"a": 1}, "b": {"__background__": 1},
                                                "__background__": {"a": 1}})

    def test_no_pickle(self):
        with tempfile.TemporaryDirectory() as directory:
            for suffix in (".pickle", ".pkl", ".pt", ".json"):
                path = Path(directory) / ("test" + suffix)
                path.write_bytes(b"cos\nsystem\n(S'false'\ntR.")
                with self.assertRaises(ValueError):
                    read_detections(path)
            path.write_text(json.dumps([dict(label="x", score=1, geometry=mapping(box(1, 2, 3, 4)))]))
            self.assertEqual(len(read_detections(path)), 1)


if __name__ == "__main__":
    unittest.main()
