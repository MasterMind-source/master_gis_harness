"""Native GDAL smoke test for the fixed IDW worker.

Run with the deployed GDAL Python interpreter, for example
``/usr/bin/python3.14 -B tests/native_smoke.py``.
"""

from hashlib import sha256
import json
import resource
import subprocess
import tempfile
import unittest
from pathlib import Path

from osgeo import gdal, ogr, osr


class NativeSmokeTest(unittest.TestCase):
    def test_idw_publication_and_receipts(self):
        self._check_idw_publication(False)

    def test_idw_publication_records_geoparquet_evidence(self):
        self._check_idw_publication(True)

    def _check_idw_publication(self, parquet):
        package = Path(__file__).resolve().parents[1]
        worker = package / "src" / "backend.py"
        with tempfile.TemporaryDirectory(prefix="gis-stat-interpolation-") as temp:
            root = Path(temp).resolve()
            workspace = root / "workspace"
            workspace.mkdir()
            (workspace / "outputs").mkdir()
            source = workspace / "observations.gpkg"
            self._write_points(source)
            if parquet:
                target = workspace / "samples.parquet"
                gdal.VectorTranslate(str(target), str(source), format="Parquet").Close()
                source = target
            snapshot = root / "source-reference.bin"
            snapshot.write_bytes(source.read_bytes())
            request = {
                "input": source.name,
                "outputDir": "outputs/idw-01",
                "layer": "samples",
                "valueField": "value",
                "method": "idw",
                "crs": "EPSG:26910",
                "extent": [0, 0, 4, 4],
                "cellSize": 1,
                "valueUnit": "mg/L",
                "observationSupport": "synthetic point campaign",
                "duplicatePolicy": "reject",
                "missingPolicy": "reject",
                "missingSentinels": [],
                "extrapolation": "inside_hull_only",
                "idw": {"power": 2, "neighbors": 3, "maxPoints": 9, "radius": 20},
                "validation": {"scheme": "spatial_block", "folds": 3, "blockSize": 1, "seed": 0},
            }
            job = {
                "request": request,
                "root": str(workspace),
                "trustedRoots": [str(workspace)],
                "limits": {
                    "maxFileBytes": 128 * 2**20,
                    "maxSamples": 4096,
                    "maxCells": 2_000_000,
                    "maxHullChecks": 50_000_000,
                    "memoryBytes": 2**30,
                },
                "runId": "01234567-89ab-cdef-0123-456789abcdef",
                "context": {
                    "sessionId": "native-smoke",
                    "callId": "native-smoke-call",
                    "tool": "spatial.interpolate",
                    "plugin": "gis-stat-interpolation",
                },
                "sourceSnapshot": snapshot.name,
                "sourceVersion": "snapshot",
            }
            if parquet:
                job["decodedSources"] = [dict(path=source.name, artifact_kind="geoparquet",
                                              sha256=sha256(source.read_bytes()).hexdigest())]
            job_path = root / "job.json"
            job_path.write_text(json.dumps(job), encoding="utf-8")
            def limit_output():
                resource.setrlimit(resource.RLIMIT_FSIZE, (2**24, 2**24))

            completed = subprocess.run(
                ["/usr/bin/python3.14", "-I", "-B", str(worker), "--job", str(job_path)],
                cwd=package,
                preexec_fn=limit_output,
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
            receipt = json.loads(completed.stdout)
            self.assertEqual(receipt["status"], "exploratory", receipt)
            self.assertEqual(receipt["backend"], "gdal_grid:invdistnn")
            output = workspace / "outputs" / "idw-01"
            self.assertEqual(
                {item.name for item in output.iterdir()},
                {"prediction.tif", "summary.json", "validation.json", "run-manifest.json"},
            )
            dataset = gdal.OpenEx(str(output / "prediction.tif"), gdal.OF_RASTER)
            self.assertIsNotNone(dataset)
            self.assertEqual((dataset.RasterXSize, dataset.RasterYSize), (4, 4))
            self.assertEqual(dataset.GetGeoTransform(), (0, 1, 0, 4, 0, -1))
            self.assertGreater(receipt["validCells"], 0)
            self.assertEqual(receipt["totalCells"], dataset.RasterXSize * dataset.RasterYSize)
            self.assertEqual(receipt["validCells"], int((dataset.GetRasterBand(1).GetMaskBand().ReadAsArray() != 0).sum()))
            validation = json.loads((output / "validation.json").read_text(encoding="utf-8"))
            self.assertEqual(receipt["coverage"], validation["metrics"]["coverage"])
            self.assertEqual(validation["metrics"]["test_count"], 9)
            for fold in validation["per_fold"]:
                del fold["blocks"]
            self.assertEqual(receipt["cv"], {key: validation[key] for key in
                                           ("scheme", "unit", "folds", "metrics", "per_fold")})
            manifest = json.loads((output / "run-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["plugin_version"], "0.2.2-rc.1")
            self.assertEqual(manifest["qc"]["raster_readback"], "PASS")
            if parquet:
                self.assertEqual(manifest["decodedSources"], job["decodedSources"])
                self.assertEqual(receipt["sourceSha256"], job["decodedSources"][0]["sha256"])

    @staticmethod
    def _write_points(path: Path) -> None:
        driver = ogr.GetDriverByName("GPKG")
        dataset = driver.CreateDataSource(str(path))
        spatial_ref = osr.SpatialReference()
        spatial_ref.ImportFromEPSG(26910)
        layer = dataset.CreateLayer("samples", spatial_ref, ogr.wkbPoint)
        layer.CreateField(ogr.FieldDefn("value", ogr.OFTReal))
        for x, y in ((x, y) for y in range(1, 4) for x in range(1, 4)):
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField("value", float(x + y))
            geometry = ogr.Geometry(ogr.wkbPoint)
            geometry.AddPoint_2D(x, y)
            feature.SetGeometry(geometry)
            layer.CreateFeature(feature)
        dataset = None


if __name__ == "__main__":
    unittest.main()
