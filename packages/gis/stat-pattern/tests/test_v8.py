"""Check real PySAL weights and deterministic global inference."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import geopandas as gpd
import numpy as np
import pyogrio
from shapely.geometry import box

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import backend
from backend import Refusal, moran, weight_graph


class SpatialPatternTest(unittest.TestCase):
    def setUp(self):
        self.limits = dict(max_vertices=64, max_edges=32, max_permutations=99, max_edge_traversals=4096)
        self.polygons = [box(x, y, x+1, y+1) for x, y in [(0, 0), (1, 0), (0, 1), (1, 1)]]
        self.ids = ["A", "B", "C", "D"]

    def test_real_weights_and_reproducible_inference(self):
        request = dict(method="rook", row_standardize=True, seed=71, permutations=99)
        matrix, stats = weight_graph(request, self.limits, self.polygons, self.ids, 4, 0, 0)
        self.assertEqual((stats["directed_edges"], stats["s0"], stats["components"]), (8, 4, 1))
        values = np.array([0., 1., 2., 3.])
        result = moran(request, self.limits, matrix, stats, values)
        self.assertAlmostEqual(result["I"], 0)
        self.assertEqual(result, moran(request, self.limits, matrix, stats, values))
        self.assertEqual(result["p_value"], (1 + result["extreme"]) / 100)
        with self.assertRaisesRegex(Refusal, "CONSTANT_FIELD"):
            moran(request, self.limits, matrix, stats, np.ones(4))

    def test_islands_and_edge_budgets_fail_closed(self):
        request = dict(method="queen", row_standardize=False, seed=71, permutations=99)
        polygons = self.polygons[:3] + [box(5, 5, 6, 6)]
        matrix, stats = weight_graph(request, self.limits, polygons, self.ids, 4, 0, 0)
        self.assertEqual(stats["island_sample"], ["D"])
        with self.assertRaisesRegex(Refusal, "ISLANDS_PRESENT"):
            moran(request, self.limits, matrix, stats, np.arange(4))
        with self.assertRaisesRegex(Refusal, "RESOURCE_LIMIT"):
            weight_graph(request, dict(self.limits, max_edges=1), polygons, self.ids, 4, 0, 0)

    def test_reject_policy_refuses_incomplete_stored_observations(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "source.gpkg"
            frame = gpd.GeoDataFrame({"id": self.ids, "value": [1., 2., None, 4.]},
                                     geometry=self.polygons, crs="EPSG:32618")
            pyogrio.write_dataframe(frame, path, layer="zones")
            job = {"request": {"layer": "zones", "id_field": "id", "value_field": "value"},
                   "limits": {"max_features": 8}}
            with patch.object(backend, "SOURCE", str(path)):
                _, ids, _, crs, n, bad_geometry, bad_value = backend.read_frame(job)
                self.assertEqual((ids, crs, n, bad_geometry, bad_value), (["A", "B", "D"], "EPSG:32618", 4, 0, 1))
                job["request"]["missing_policy"] = "reject"
                with self.assertRaisesRegex(Refusal, "INVALID_INPUT"):
                    backend.read_frame(job)
