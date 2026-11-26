"""Native GDAL smoke tests for terrain viewshed and line of sight."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from osgeo import gdal, osr
import numpy as np


class NativeVisibilitySmoke(unittest.TestCase):
    def setUp(self):
        self.package = Path(__file__).resolve().parents[1]
        self.worker = self.package / "src" / "backend.py"
        self.gdal_version = gdal.VersionInfo("RELEASE_NAME")

    def make_dem(self, path, ridge=False):
        dataset = gdal.GetDriverByName("GTiff").Create(str(path), 9, 9, 1, gdal.GDT_Float32)
        srs = osr.SpatialReference(); srs.ImportFromEPSG(32610)
        dataset.SetProjection(srs.ExportToWkt()); dataset.SetGeoTransform((0, 10, 0, 90, 0, -10))
        values = np.zeros((9, 9), dtype=np.float32)
        if ridge:
            values[:, 4] = 30.0
        dataset.GetRasterBand(1).SetNoDataValue(-9999)
        dataset.GetRasterBand(1).WriteArray(values)
        dataset = None

    def run_worker(self, workspace, args):
        private = workspace / "private"; private.mkdir()
        job = {
            "tool": "terrain.visibility", "args": args, "root": str(workspace),
            "trustedRoots": [str(workspace)], "gdalVersion": self.gdal_version,
            "limits": {"maxFileBytes": 16 * 2**20, "maxCells": 10000, "maxOutputBytes": 16 * 2**20, "memoryBytes": 8 * 2**30, "timeoutMs": 30000},
            "context": {"sessionId": "native-smoke", "callId": "native-smoke-call"},
        }
        job_path = private / "job.json"; job_path.write_text(json.dumps(job), encoding="utf-8")
        completed = subprocess.run(["/usr/bin/python3.14", "-I", "-B", str(self.worker), "--job", str(job_path)], cwd=self.package, capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        value = json.loads(completed.stdout)
        self.assertTrue(value.get("success"), value)
        return value

    def test_viewshed_known_flat_grid(self):
        with tempfile.TemporaryDirectory(prefix="gis-terrain-visibility-") as temp:
            workspace = Path(temp); self.make_dem(workspace / "flat.tif")
            receipt = self.run_worker(workspace, {"operation": "viewshed", "dem": "flat.tif", "observer": {"x": 15, "y": 75, "height_m": 2}, "output": "viewshed.tif", "backend": "gdal_viewshed", "max_distance_m": 1000, "earth_curvature": "disabled"})
            self.assertEqual(receipt["output"]["mediaType"], "image/tiff")
            self.assertEqual(receipt["qc"]["status"], "PASSED")
            self.assertTrue((workspace / "viewshed.tif").is_file())
            dataset = gdal.Open(str(workspace / "viewshed.tif")); self.assertEqual((dataset.RasterXSize, dataset.RasterYSize), (9, 9))
            self.assertIn(1, set(dataset.GetRasterBand(1).ReadAsArray().ravel().tolist()))

    def test_line_of_sight_reports_blocked_ridge(self):
        with tempfile.TemporaryDirectory(prefix="gis-terrain-visibility-") as temp:
            workspace = Path(temp); self.make_dem(workspace / "ridge.tif", ridge=True)
            receipt = self.run_worker(workspace, {"operation": "line_of_sight", "dem": "ridge.tif", "observer": {"x": 15, "y": 45, "height_m": 1}, "target": {"x": 75, "y": 45, "height_m": 1}, "output": "los.json", "backend": "gdal_viewshed", "earth_curvature": "disabled"})
            self.assertEqual(receipt["result"]["status"], "blocked")
            self.assertEqual(json.loads((workspace / "los.json").read_text())["status"], "blocked")

    def test_invalid_geographic_crs_is_refused(self):
        with tempfile.TemporaryDirectory(prefix="gis-terrain-visibility-") as temp:
            workspace = Path(temp); dataset = gdal.GetDriverByName("GTiff").Create(str(workspace / "bad.tif"), 3, 3, 1, gdal.GDT_Float32)
            srs = osr.SpatialReference(); srs.ImportFromEPSG(4326); dataset.SetProjection(srs.ExportToWkt()); dataset.SetGeoTransform((0, 1, 0, 3, 0, -1)); dataset.GetRasterBand(1).WriteArray(np.zeros((3, 3), dtype=np.float32)); dataset = None
            private = workspace / "private"; private.mkdir(); job = {"tool": "terrain.visibility", "args": {"operation": "viewshed", "dem": "bad.tif", "observer": {"x": 1, "y": 1, "height_m": 1}, "output": "bad-out.tif", "backend": "gdal_viewshed", "max_distance_m": 10}, "root": str(workspace), "trustedRoots": [str(workspace)], "gdalVersion": self.gdal_version, "limits": {"maxFileBytes": 16 * 2**20, "maxCells": 10000, "maxOutputBytes": 16 * 2**20, "memoryBytes": 8 * 2**30, "timeoutMs": 30000}, "context": {"sessionId": "s", "callId": "c"}}
            path = private / "job.json"; path.write_text(json.dumps(job))
            completed = subprocess.run(["/usr/bin/python3.14", "-I", "-B", str(self.worker), "--job", str(path)], cwd=self.package, capture_output=True, text=True, timeout=60)
            self.assertEqual(json.loads(completed.stdout)["code"], "CRS")

    def test_unimplemented_curvature_model_is_refused(self):
        with tempfile.TemporaryDirectory(prefix="gis-terrain-visibility-") as temp:
            workspace = Path(temp); self.make_dem(workspace / "flat.tif")
            value = self.run_worker_refusal(workspace, {"operation": "viewshed", "dem": "flat.tif", "observer": {"x": 15, "y": 75, "height_m": 2}, "output": "curved.tif", "backend": "gdal_viewshed", "max_distance_m": 1000, "earth_curvature": "backend_model"})
            self.assertEqual(value["code"], "BACKEND_UNAVAILABLE")

    def run_worker_refusal(self, workspace, args):
        private = workspace / "private"; private.mkdir()
        job = {"tool": "terrain.visibility", "args": args, "root": str(workspace), "trustedRoots": [str(workspace)], "gdalVersion": self.gdal_version, "limits": {"maxFileBytes": 16 * 2**20, "maxCells": 10000, "maxOutputBytes": 16 * 2**20, "memoryBytes": 8 * 2**30, "timeoutMs": 30000}, "context": {"sessionId": "native-smoke", "callId": "refusal"}}
        path = private / "job.json"; path.write_text(json.dumps(job), encoding="utf-8")
        completed = subprocess.run(["/usr/bin/python3.14", "-I", "-B", str(self.worker), "--job", str(path)], cwd=self.package, capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        value = json.loads(completed.stdout); self.assertFalse(value.get("success"), value); return value


if __name__ == "__main__":
    unittest.main()
