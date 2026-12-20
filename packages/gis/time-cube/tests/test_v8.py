"""Check the streamed reducer and independently reopened NetCDF and QA TIFF."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import netCDF4
import numpy as np
from pyproj import CRS
import rasterio

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import backend


class TimeCubeTest(unittest.TestCase):
    def test_streamed_mean_and_reopened_counts_preserve_support(self):
        req = {"operation": "mean", "min_valid": 2}
        grid = {"width": 2, "height": 1, "wkt": CRS.from_epsg(4326).to_wkt(), "affine": [0, 1, 0, 1, 0, -1]}
        samples = [(np.array([[1e308, np.nan]]), np.array([[True, True]]), np.array([[True, False]])),
                   (np.array([[-1e308, np.nan]]), np.array([[True, False]]), np.array([[True, False]]))]
        with patch.object(backend, "sample", side_effect=samples):
            values, counts = backend.reduce_bins({"request": req}, [[(0, 0, {}), (1, 1, {})], []], grid, (1, 0))
        self.assertEqual(values[0, 0, 0], 0.)
        self.assertTrue(np.isnan(values[0, 0, 1]))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cube.nc"
            qa_path = Path(tmp) / "qa.tif"
            coords = backend.write_cube(path, req, grid, "example", "K", 0, 1000000, values, counts)
            self.assertEqual(backend.check_cube(path, grid, coords, values, counts, 2, "K", "mean"),
                             ({"n_total": 4, "n_valid": 2, "n_excluded_qa": 1, "n_nodata": 1}, 3))
            backend.write_qa(qa_path, grid, counts)
            with rasterio.open(qa_path) as qa:
                self.assertEqual(qa.count, 8)
                self.assertEqual(qa.read(2).tolist(), [[2, 0]])
            with netCDF4.Dataset(path, "r+") as dataset:
                dataset["value"].units = "m"
            with self.assertRaisesRegex(backend.Refusal, "QC_FAILED"):
                backend.check_cube(path, grid, coords, values, counts, 2, "K", "mean")

    def test_duplicate_instants_and_zero_step_are_refused(self):
        start = "2024-01-01T00:00:00Z"
        window = dict(start=start, end="2024-01-01T01:00:00Z", step_seconds=3600)
        job = {"request": {"window": window}, "limits": {"max_bins": 8}, "observations": [
            {"acquired_at": start, "registered_at": start},
            {"acquired_at": "2023-12-31T19:00:00-05:00", "registered_at": start}]}
        with self.assertRaisesRegex(backend.Refusal, "DUPLICATE_TIMESTAMP"):
            backend.timeline(job)
        window["step_seconds"] = 0
        with self.assertRaisesRegex(backend.Refusal, "INVALID_INTERVAL"):
            backend.timeline(job)
