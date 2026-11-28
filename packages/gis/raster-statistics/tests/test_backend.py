import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()


BACKEND = Path(__file__).resolve().parents[1] / "src" / "backend.py"
PYTHON = "/usr/bin/python3.14"


def projected_srs(epsg=3857):
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(epsg)
    return srs


def make_raster(path: Path, values, nodata=-9999.0, srs=None):
    rows = len(values)
    cols = len(values[0])
    driver = gdal.GetDriverByName("GTiff")
    ds = driver.Create(str(path), cols, rows, 1, gdal.GDT_Float64, options=["COMPRESS=NONE"])
    ds.SetGeoTransform((0, 1, 0, rows, 0, -1))
    ds.SetProjection((srs or projected_srs()).ExportToWkt())
    band = ds.GetRasterBand(1)
    band.SetNoDataValue(nodata)
    band.WriteArray(np.asarray(values, dtype=np.float64))
    band.FlushCache()
    ds.FlushCache()
    ds = None


def make_zones(path: Path, srs=None, polygon=(0, 1.5, 1, 2), zone_id="zone-a"):
    driver = ogr.GetDriverByName("GPKG")
    ds = driver.CreateDataSource(str(path))
    layer = ds.CreateLayer("zones", srs=srs or projected_srs(), geom_type=ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn("zone_id", ogr.OFTString))
    x0, x1, y0, y1 = polygon
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)):
        ring.AddPoint_2D(x, y)
    geom = ogr.Geometry(ogr.wkbPolygon)
    geom.AddGeometry(ring)
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetField("zone_id", zone_id)
    feature.SetGeometry(geom)
    layer.CreateFeature(feature)
    ds = None


class BackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="gis-raster-statistics-")
        self.root = Path(self.tmp.name) / "workspace"
        self.root.mkdir()
        self.run_dir = Path(self.tmp.name) / "run"
        self.run_dir.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_job(self, tool, args, call_id="call-1", expect_success=True):
        job = {
            "tool": tool,
            "args": args,
            "root": str(self.root),
            "trustedRoots": [str(Path(self.tmp.name))],
            "limits": {
                "maxFileBytes": 16 * 1024 * 1024,
                "maxCells": 1000,
                "maxZones": 10,
                "maxComparisons": 10000,
                "maxOutputBytes": 1024 * 1024,
                "memoryBytes": 2 * 1024 * 1024 * 1024,
                "timeoutMs": 30000,
            },
            "context": {"sessionId": "session-1", "callId": call_id},
        }
        call_dir = self.run_dir / f"{call_id}-{len(list(self.run_dir.iterdir()))}"
        call_dir.mkdir()
        job_path = call_dir / "job.json"
        job_path.write_text(json.dumps(job), encoding="utf-8")
        result = subprocess.run(
            [PYTHON, "-I", "-B", str(BACKEND), "--job", str(job_path)],
            cwd=call_dir,
            text=True,
            capture_output=True,
            timeout=45,
            check=False,
        )
        self.assertEqual(result.stderr, "", result.stderr)
        self.assertTrue(result.stdout, result)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt.get("success"), expect_success, receipt)
        return receipt

    def test_full_band_statistics_exclude_declared_nodata(self):
        make_raster(self.root / "input.tif", [[1, 2], [3, -9999]])
        receipt = self.run_job(
            "raster.band_statistics",
            {"input": "input.tif", "output": "band.json", "bands": [1]},
        )
        row = receipt["results"][0]
        self.assertEqual((row["totalCount"], row["validCount"], row["invalidCount"]), (4, 3, 1))
        self.assertEqual((row["min"], row["max"], row["sum"], row["mean"]), (1.0, 3.0, 6.0, 2.0))
        self.assertEqual(receipt["backend"]["name"], "GDAL")
        artifact = json.loads((self.root / "band.json").read_text())
        self.assertEqual(artifact["parameters"]["bands"], [1])
        self.assertEqual(artifact["results"], receipt["results"])

    def test_exact_polygon_coverage_is_weighted_by_valid_pixels(self):
        make_raster(self.root / "input.tif", [[1, 2], [3, 4]])
        make_zones(self.root / "zones.gpkg")
        receipt = self.run_job(
            "raster.zonal_statistics",
            {
                "raster": "input.tif",
                "zones": "zones.gpkg",
                "zoneLayer": "zones",
                "zoneIdField": "zone_id",
                "bands": [1],
                "output": "zonal.json",
                "statistics": ["count", "valid_area", "sum", "mean", "min", "max"],
                "weighting": "COVERAGE_FRACTION",
                "boundaryRule": "EXACT_COVERAGE",
                "nodataPolicy": "EXCLUDE_DECLARED_NODATA_AND_MASK",
            },
        )
        row = receipt["results"][0]
        self.assertEqual((row["zoneId"], row["band"], row["count"]), ("zone-a", 1, 2))
        self.assertAlmostEqual(row["weightedCount"], 1.5)
        self.assertAlmostEqual(row["validArea"], 1.5)
        self.assertAlmostEqual(row["sum"], 2.0)
        self.assertAlmostEqual(row["mean"], 4 / 3)
        self.assertEqual((row["min"], row["max"]), (1.0, 2.0))
        self.assertEqual(receipt["backend"]["name"], "GDAL/OGR GEOS")

    def test_same_session_band_then_zonal_linkage(self):
        """Exercise the two native routes with one Session identity and outputs chained."""
        make_raster(self.root / "input.tif", [[1, 2], [3, -9999]])
        make_zones(self.root / "zones.gpkg")
        band = self.run_job(
            "raster.band_statistics",
            {"input": "input.tif", "output": "chain-band.json", "bands": [1]},
            call_id="chain-band",
        )
        self.assertEqual(band["callId"], "chain-band")
        zonal = self.run_job(
            "raster.zonal_statistics",
            {
                "raster": "input.tif", "zones": "zones.gpkg", "zoneLayer": "zones", "zoneIdField": "zone_id",
                "bands": [1], "output": "chain-zonal.json", "statistics": ["mean"],
                "weighting": "COVERAGE_FRACTION", "boundaryRule": "EXACT_COVERAGE",
                "nodataPolicy": "EXCLUDE_DECLARED_NODATA_AND_MASK",
            },
            call_id="chain-zonal",
        )
        self.assertEqual(zonal["callId"], "chain-zonal")
        self.assertEqual(band["sessionId"], zonal["sessionId"])
        self.assertTrue((self.root / "chain-band.json").exists())
        self.assertTrue((self.root / "chain-zonal.json").exists())

    def test_refusals_keep_destination_atomic_and_reject_crs_mismatch(self):
        make_raster(self.root / "input.tif", [[1, 2], [3, 4]])
        self.assertEqual(
            self.run_job("raster.band_statistics", {"input": "../input.tif", "output": "bad.json", "bands": [1]}, expect_success=False)["code"],
            "PATH",
        )
        (self.root / "already.json").write_text("keep", encoding="utf-8")
        refusal = self.run_job("raster.band_statistics", {"input": "input.tif", "output": "already.json", "bands": [1]}, expect_success=False)
        self.assertEqual(refusal["code"], "OUTPUT_EXISTS")
        self.assertEqual((self.root / "already.json").read_text(), "keep")
        other_srs = projected_srs(32650)
        make_zones(self.root / "zones.gpkg", srs=other_srs)
        refusal = self.run_job(
            "raster.zonal_statistics",
            {
                "raster": "input.tif", "zones": "zones.gpkg", "zoneLayer": "zones", "zoneIdField": "zone_id",
                "bands": [1], "output": "bad-zonal.json", "statistics": ["mean"],
                "weighting": "COVERAGE_FRACTION", "boundaryRule": "EXACT_COVERAGE",
                "nodataPolicy": "EXCLUDE_DECLARED_NODATA_AND_MASK",
            },
            expect_success=False,
        )
        self.assertEqual(refusal["code"], "CRS_MISMATCH")
        self.assertFalse((self.root / "bad-zonal.json").exists())


if __name__ == "__main__":
    unittest.main()
