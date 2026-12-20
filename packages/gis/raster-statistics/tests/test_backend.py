import json
import os
import sys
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
sys.path.insert(0, str(BACKEND.parent))
from backend import QuantileSpill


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

    def run_job(self, tool, args, call_id="call-1", expect_success=True, limits=None, measure_rss=False):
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
        job["limits"].update(limits or {})
        call_dir = self.run_dir / f"{call_id}-{len(list(self.run_dir.iterdir()))}"
        call_dir.mkdir()
        job_path = call_dir / "job.json"
        job_path.write_text(json.dumps(job), encoding="utf-8")
        scratch = call_dir / "spill"
        scratch.mkdir()
        argv = [PYTHON, "-I", "-B"]
        if measure_rss:
            argv += ["-c", """
from pathlib import Path
import runpy
import sys
import numpy
from osgeo import gdal, osr

def rss(field):
    rows = Path('/proc/self/status').read_text().splitlines()
    return int(next(row for row in rows if row.startswith(field + ':')).split()[1])

Path('/proc/self/clear_refs').write_text('5')
baseline = rss('VmRSS')
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
print(rss('VmHWM'), baseline, file=sys.stderr)
"""]
        result = subprocess.run(
            [*argv, str(BACKEND), "--job", str(job_path)],
            cwd=call_dir,
            text=True,
            capture_output=True,
            timeout=45,
            check=False,
            env={**os.environ, "TMPDIR": str(scratch), "OPENBLAS_NUM_THREADS": "1", "GDAL_CACHEMAX": "16"},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(scratch.iterdir()), [])
        if measure_rss:
            peak_kib, baseline_kib = map(int, result.stderr.split())
            self.assertLess(peak_kib - baseline_kib, 64 * 1024, result.stderr)
            print(f"statistics worker peak RSS: {peak_kib / 1024:.1f} MiB (baseline {baseline_kib / 1024:.1f} MiB)")
        else:
            self.assertEqual(result.stderr, "", result.stderr)
        self.assertTrue(result.stdout, result)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt.get("success"), expect_success, receipt)
        return receipt

    def test_exact_quantiles_spill_with_a_three_value_buffer(self):
        rng = np.random.default_rng(42)
        samples = np.concatenate((rng.normal(size=1507), np.repeat([-4., 0., 12.], 31),
                                  [-1e100, -1e-100, -0., 1e-100, 1e100]))
        probabilities = np.r_[0., 1., 0.5, rng.random(97)]
        with tempfile.NamedTemporaryFile(dir=self.run_dir) as file:
            spill = QuantileSpill(file, samples.nbytes, buffer_cells=3)
            spill.add(samples)
            self.assertEqual(Path(file.name).stat().st_size, samples.nbytes)
            np.testing.assert_allclose(spill.quantiles(probabilities), np.quantile(samples, probabilities),
                                       rtol=4 * np.finfo(np.float64).eps, atol=0)
        self.assertEqual(list(self.run_dir.iterdir()), [])

    def test_large_exact_distribution_bounds_rss_and_cleans_up_spill(self):
        width, height = 8192, 2048
        path = self.root / "large.tif"
        with gdal.GetDriverByName("GTiff").Create(
            str(path), width, height, 1, gdal.GDT_Float64, options=["TILED=YES", "COMPRESS=DEFLATE"]
        ) as ds:
            ds.SetGeoTransform((0, 1, 0, height, 0, -1))
            ds.SetSpatialRef(projected_srs())
            band = ds.GetRasterBand(1)
            left = np.full((256, width // 2), 1.)
            right = np.full_like(left, 4.)
            for y in range(0, height, 256):
                band.WriteArray(left, 0, y)
                band.WriteArray(right, width // 2, y)
        spec = dict(ddof=0, method="linear", breaks=[2], quantiles=[0, 0.5, 1])
        args = dict(input=path.name, bands=[1], distribution=spec, output="large.json")
        limits = {"maxCells": width * height, "stagingBytes": 160 << 20}
        row = self.run_job("raster.band_statistics", args, limits=limits, measure_rss=True)["results"][0]
        self.assertEqual(row["validCount"], width * height)
        self.assertEqual(row["mean"], 2.5)
        self.assertEqual(row["distribution"]["stddev"], 1.5)
        self.assertEqual(row["distribution"]["quantiles"], [1., 2.5, 4.])
        refusal = self.run_job("raster.band_statistics", dict(args, output="over-quota.json"), expect_success=False,
                               limits={**limits, "stagingBytes": path.stat().st_size + (1 << 20)})
        self.assertEqual(refusal["code"], "RESOURCE_LIMIT")
        self.assertFalse((self.root / "over-quota.json").exists())

    def sample_args(self):
        return dict(raster="input.tif", output="samples.json", table="验证点.txt", datasetRole="validation",
                    bands=[1], encoding="GB18030", tableEpsg=4326, axisOrder="lon_lat", measuredUnit="mg/L",
                    columns=dict(id="ID", longitude="Lon", latitude="Lan", measured="实测"))

    def test_points_9_and_10_swap_preserves_id_measurement_and_physical_row(self):
        make_raster(self.root / "input.tif", [[1, 2], [3, -9999]], srs=projected_srs(4326))
        args = self.sample_args()
        header = "ID\tLan\t   Lon\t   \t实测\r\n"
        rows = ["9\t2\t0\t0.041", "10\t2\t1\t0.0445"]
        for i in range(2):
            (self.root / args["table"]).write_text(header + "\n" + "\r\n".join(rows), encoding="gb18030")
            args["output"] = f"order{i}.json"
            result = self.run_job("raster.sample_points", args)
            self.assertNotIn("records", result)
            self.assertEqual(result["schema"], "raster-samples/1")
            records = json.loads((self.root / args["output"]).read_text())["records"]
            self.assertEqual([r["source_row"] for r in records], [3, 4])
            self.assertEqual([r["original_id"] for r in records], ["9", "10"] if i == 0 else ["10", "9"])
            self.assertEqual({(r["dataset_role"], r["original_id"]): (r["measured_value"], r["measured_unit"],
                              r["col"], r["bands"][0]["value"]) for r in records},
                             {("validation", "9"): (0.041, "mg/L", 0, 1), ("validation", "10"): (0.0445, "mg/L", 1, 2)})
            rows.reverse()

    def test_csv_duplicate_parse_nodata_and_half_open_edges(self):
        make_raster(self.root / "input.tif", [[1, 2], [3, -9999]], srs=projected_srs(4326))
        args = dict(self.sample_args(), encoding="UTF-8", table="points.csv")
        (self.root / args["table"]).write_text(
            '\ufeffID,Lan,Lon,实测\n"9,0",1,0,2\n10,1,1,3\n10,2,2,4\n11,0,0,5\n12,1,,0\n13,2,-0.1,5\n14,2,1,nan\n',
            encoding="utf-8")
        receipt = self.run_job("raster.sample_points", args)
        self.assertEqual(receipt["summary"], dict(rows=7, duplicateRows=2, parseFailures=2, outOfBounds=3,
                                                   bands=[dict(band=1, ok=1, noData=1)]))
        rows = json.loads((self.root / args["output"]).read_text())["records"]
        self.assertEqual(rows[0]["original_id"], "9,0")
        self.assertEqual(rows[0]["bands"][0]["value"], 3)
        self.assertEqual([r["duplicate_id"] for r in rows[:3]], [False, True, True])
        self.assertEqual([r["bands"][0]["status"] for r in rows],
                         ["OK", "NODATA", "OUT_OF_BOUNDS", "OUT_OF_BOUNDS", "PARSE_FAILURE", "OUT_OF_BOUNDS", "PARSE_FAILURE"])
        self.assertTrue(all(r["bands"][0]["value"] is None for r in rows[1:]))

    def test_point_table_refusals_and_budgets(self):
        make_raster(self.root / "input.tif", [[1]])
        args = self.sample_args()
        (self.root / args["table"]).write_text("ID Lan Lon 实测\n1 1 1 1\n2 1 1 2", encoding="gb18030")
        for patch, code in [({"points": []}, "INPUT"), ({"encoding": "UTF-8"}, "ENCODING"),
                            ({"table": "points.json"}, "PATH"), ({"tableEpsg": 3857}, "CRS_MISMATCH"),
                            ({"datasetRole": "x" * 65536}, "INPUT"), ({"columns": {}}, "COLUMNS"),
                            ({"axisOrder": "lat_lon"}, "INPUT"), ({"bands": [1, 1]}, "BAND")]:
            refusal = self.run_job("raster.sample_points", {**args, **patch}, expect_success=False)
            self.assertEqual(refusal["code"], code)
        for limits, code in [({"maxComparisons": 1}, "RESOURCE_LIMIT"), ({"maxOutputBytes": 512}, "OUTPUT_LIMIT")]:
            refusal = self.run_job("raster.sample_points", args, expect_success=False, limits=limits)
            self.assertEqual(refusal["code"], code)
        self.assertFalse((self.root / args["output"]).exists())

    def test_masked_distribution_denominators_empty_bins_and_class_edges(self):
        make_raster(self.root / "input.tif", [[1, 2, 3], [4, -9999, 20]])
        make_raster(self.root / "mask.tif", [[1, 1, 1], [1, 1, 0]])
        spec = dict(ddof=0, method="linear", breaks=[1, 2, 3, 4], quantiles=[0.75, 0, 0.25, 1])
        args = dict(input="input.tif", bands=[1], mask="mask.tif", distribution=spec)
        for ddof in (0, 1):
            spec["ddof"] = ddof
            row = self.run_job("raster.band_statistics", dict(args, output=f"d{ddof}.json"))["results"][0]
            self.assertEqual(row["validCount"], 4)
            d = row["distribution"]
            self.assertEqual((d["ddof"], d["median"], d["method"]), (ddof, 2.5, "linear"))
            self.assertAlmostEqual(d["stddev"], (5 / (4 - ddof)) ** 0.5)
            self.assertEqual(d["quantiles"], [3.25, 1, 1.75, 4])
            self.assertEqual(d["histogram"], [0, 1, 1, 1, 1])
            self.assertEqual(sum(d["classAreas"]), d["validArea"])
        for n in (0, 1):
            make_raster(self.root / "mask.tif", [[n, 0, 0], [0, 0, 0]])
            d = self.run_job("raster.band_statistics", dict(args, output=f"small{n}.json"))["results"][0]["distribution"]
            self.assertIsNone(d["stddev"])
            self.assertEqual(d["median"], 1 if n else None)
        for patch in [{"method": "nearest"}, {"ddof": 2}, {"quantiles": [-1]}, {"breaks": [3, 3]}]:
            invalid = dict(args, output="bad.json", distribution={**spec, **patch})
            self.assertEqual(self.run_job("raster.band_statistics", invalid, expect_success=False)["code"], "INPUT")
        make_raster(self.root / "mask.tif", [[1]])
        self.assertEqual(self.run_job("raster.band_statistics", dict(args, output="bad.json"),
                                      expect_success=False)["code"], "GRID_MISMATCH")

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
