"""Numerical edge cases exercised against the library payload entrypoints."""
import csv
import importlib.util
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


LIBRARY = Path(__file__).resolve().parents[3] / "lib"
OPERATORS = LIBRARY / "operators"


def load(name):
    spec = importlib.util.spec_from_file_location(name, OPERATORS / name / "payload" / "worker.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


TIME_SERIES = load("long-term-time-series")
VALIDATION = load("spatiotemporal-validation")
MATCH_PARAMS = {"time_tolerance_seconds": 10, "radius_m": 2000, "weighting": "nearest"}


def invoke(worker, data, params):
    with TemporaryDirectory(prefix=".unit-") as directory:
        path = Path(directory)
        input_file = path / "observations.json"
        input_file.write_text(json.dumps(data), encoding="utf-8")
        result = worker.run({"protocol": "gis.extension.invoke.v1", "kind": "operator",
                             "inputs": {input_file.name: str(input_file)}, "output_dir": directory, "params": params})
        artifacts = {f: (path / f).read_text(encoding="utf-8").splitlines() for f in result["files"]}
        return result["value"], artifacts


def row(value, timestamp="2024-01-01T12:00:00Z", lon=0, station_id="a", lat=0):
    return dict(value=value, timestamp=timestamp, lon=lon, lat=lat, station_id=station_id)


class TimeSeriesTests(unittest.TestCase):
    def test_monthly_climatology_uses_utc_and_handles_zero_spread(self):
        data = {"observations": [
            row(11, "2021-02-02T00:00:00Z"), row(2, "2020-02-01T00:30:00+01:00"), row(11, "2020-02-01T00:00:00Z"),
            row(6, "2021-01-31T00:00:00Z"),
        ]}
        value, files = invoke(TIME_SERIES, data, {"min_segment_length": 2, "artifact": "csv"})
        self.assertEqual(value["climatology"], [{"period": 1, "n": 2, "mean": 4, "std": 2},
                                                {"period": 2, "n": 2, "mean": 11, "std": 0}])
        series = list(csv.DictReader(files["series.csv"]))
        self.assertEqual([float(entry["anomaly"]) for entry in series], [-2, 0, 2, 0])
        self.assertEqual([entry["z_anomaly"] for entry in series], ["-1.0", "", "1.0", ""])

    def test_tie_correction_and_continuity(self):
        trend = TIME_SERIES.sen_mann_kendall(list(range(6)), [1, 1, 2, 2, 3, 3], 0.05)
        self.assertAlmostEqual(trend["slope"], 0.5)
        self.assertAlmostEqual(trend["intercept"], 0.75)
        self.assertEqual(trend["S"], 12)
        self.assertAlmostEqual(trend["variance"], 76 / 3)
        self.assertAlmostEqual(trend["Z"], 11 / math.sqrt(76 / 3))
        self.assertAlmostEqual(trend["p_value"], 0.02885378879334772)
        self.assertEqual(trend["trend"], "increasing")

    def test_constant_series_keeps_earliest_admissible_break(self):
        data = {"observations": [row(2, f"2020-01-{i:02}T00:00:00Z") for i in range(1, 9)]}
        value, files = invoke(TIME_SERIES, data, {})
        self.assertEqual(files, {})
        self.assertEqual(value["theil_sen_mann_kendall"], dict(
            slope=0, intercept=2, S=0, variance=0, Z=0, p_value=1, trend="no_trend"))
        self.assertEqual(value["segmented"]["breakpoint_index"], 3)
        self.assertEqual(value["segmented"]["sse_improvement"], 0)
        self.assertIsNone(value["segmented"]["delta_bic"])

    def test_elapsed_days_with_irregular_sampling(self):
        data = {"observations": [row(9 - 2 * day, f"2020-01-{day+1:02}T00:00:00Z") for day in [0, 1, 3, 7, 10, 13]]}
        value, _ = invoke(TIME_SERIES, data, {})
        trend = value["theil_sen_mann_kendall"]
        self.assertEqual((trend["slope"], trend["intercept"], trend["trend"]), (-2, 9, "decreasing"))

    def test_duplicate_instant_is_refused(self):
        data = {"observations": [row(1), row(2, "2024-01-01T13:00:00+01:00"), row(3), row(4)]}
        with self.assertRaisesRegex(ValueError, "unique"):
            invoke(TIME_SERIES, data, {"min_segment_length": 2})


class ValidationTests(unittest.TestCase):
    def test_distance_weights_and_colocation(self):
        target = [row(20)]
        near, far = row(10, lon=0.005), row(40, lon=0.01, station_id="b")
        data = {"target": target, "reference": [near, far]}
        for method, expected in [("nearest", 10), ("inverse_distance", 20)]:
            with self.subTest(method=method):
                value, _ = invoke(VALIDATION, data, {**MATCH_PARAMS, "weighting": method})
                self.assertAlmostEqual(20 - value["Bias"], expected, places=10)
        sigma = math.pi * 6371008.8 / 36000
        value, _ = invoke(VALIDATION, data, {**MATCH_PARAMS, "weighting": "gaussian", "gaussian_sigma_m": sigma})
        ratio = math.exp(-1.5)
        self.assertAlmostEqual(20 - value["Bias"], (10 + 40 * ratio) / (1 + ratio), places=9)
        value, _ = invoke(VALIDATION, {"target": target, "reference": [row(7), far]},
                          {**MATCH_PARAMS, "weighting": "inverse_distance"})
        self.assertEqual(value["Bias"], 13)

    def test_spatial_and_temporal_limits_ties_and_csv_columns(self):
        target = row(9, lon=179.999)
        reference = [
            row(100, lon=150), row(100, "2024-01-01T11:59:49Z", lon=-179.999),
            row(4, "2024-01-01T12:00:10Z", lon=-179.999),
            row(3, "2024-01-01T11:59:50Z", lon=-179.999),
        ]
        value, files = invoke(VALIDATION, {"target": [target], "reference": reference}, {**MATCH_PARAMS, "artifact": "csv"})
        self.assertEqual(value, dict(n=1, R=None, R2=None, Bias=6, RMSE=6, ubRMSE=0, MAE=6, TC=None))
        self.assertEqual(list(csv.DictReader(files["matched-pairs.csv"])), [
            dict(timestamp="2024-01-01T12:00:00+00:00", lat="0", lon="179.999", target="9", reference="3.0", error="6.0")])

    def test_no_matches_and_undefined_tc_remain_json_null(self):
        data = {"target": [row(1)], "reference": [row(100, lon=5)],
                "triple_collocation": {"x": [1, 1, 1], "y": [1, 2, 3], "z": [2, 4, 6]}}
        value, files = invoke(VALIDATION, data, {**MATCH_PARAMS, "artifact": "json"})
        self.assertEqual(value, dict(n=0, R=None, R2=None, Bias=None, RMSE=None, ubRMSE=None, MAE=None,
                                    TC=dict(n=3, sigma_x=None, sigma_y=None, sigma_z=None,
                                            snr_x=None, snr_y=None, snr_z=None)))
        self.assertEqual(files["matched-pairs.json"], ["[]"])

    def test_tc_rejects_misaligned_series(self):
        with self.assertRaisesRegex(ValueError, "aligned"):
            VALIDATION.triple_collocation({"x": [1, 2, 3], "y": [1, 2, 3, 4], "z": [1, 2, 3]})


class ConservativeGridTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.worker = load("conservative-grid-resampling")

    def test_full_integral_matches_independent_equal_area_oracle_in_two_crs(self):
        from pyproj import Transformer

        source, values, nodata = self.worker.source_grid({"grid.json": OPERATORS / "conservative-grid-resampling/grid.json"})
        xs, ys, crs = source
        oracle = Transformer.from_crs(crs, 6933, always_xy=True)
        mx, _ = oracle.transform(xs, [ys[0]] * len(xs))
        _, my = oracle.transform([xs[0]] * len(ys), ys)
        expected = (mx[1] - mx[0]) * (7 * (my[0] - my[1]) + 7 * (my[1] - my[2]))
        for epsg in (32632, 3035):
            with self.subTest(epsg=epsg):
                project = Transformer.from_crs(crs, epsg, always_xy=True)
                left, bottom, right, top = project.transform_bounds(xs[0], ys[-1], xs[-1], ys[0], densify_pts=201)
                target = self.worker.grid([left - 100, bottom - 100, right + 100, top + 100], [7, 9], epsg)
                metrics, raster = self.worker.resample(source, values, nodata, target)
                self.assertLess(abs(metrics["source_integral"] / expected - 1), 2e-8)
                self.assertLess(abs(metrics["target_integral"] / expected - 1), 2e-8)
                self.assertLess(metrics["relative_mass_error"], 1e-12)
                self.assertGreater(metrics["valid_coverage"], 0.5)
                self.assertLess(metrics["valid_coverage"], 0.8)
                self.assertTrue(any(value is None for row in raster["values"] for value in row))

    def test_clipping_valid_area_denominator_and_resolution(self):
        import numpy as np

        source = self.worker.grid([0, 0, 2, 1], [1, 2], 6933)
        target = self.worker.target_grid(dict(target_epsg=6933, target_bounds=[0.5, 0, 2.5, 1], target_resolution=[1, 1]))
        metrics, output = self.worker.resample(source, np.array([[4., -9999.]]), -9999, target)
        self.assertAlmostEqual(metrics["source_integral"], 2, places=7)
        self.assertAlmostEqual(metrics["target_integral"], 2, places=7)
        self.assertAlmostEqual(metrics["full_source_integral"], 4, places=7)
        self.assertAlmostEqual(metrics["valid_coverage"], 0.25, places=7)
        self.assertEqual(output["values"], [[4., None]])

    def test_reads_geotiff_and_preserves_zero_overlap(self):
        import numpy as np
        from affine import Affine
        from pyproj import CRS
        from scientific_grid import configure, create_grid, write_band

        configure()
        with TemporaryDirectory(prefix=".unit-") as directory:
            filename = Path(directory) / "source.tif"
            samples = np.array([[40, -9999], [80, 100]], dtype=np.int16)
            transform = Affine(100, 0, 500000, 0, -100, 4000000)
            with create_grid(filename, b"GTiff", 2, 2, 1, samples.dtype, transform, CRS.from_epsg(32632), -9999) as dst:
                write_band(dst, 1, samples)
            source, actual, fill = self.worker.source_grid({"source.tif": filename})
            np.testing.assert_array_equal(actual, samples)
            self.assertEqual(fill, -9999)
            target = self.worker.grid([510000, 4000000, 511000, 4001000], [1, 1], 32632)
            metrics, raster = self.worker.resample(source, actual, fill, target)
            self.assertEqual(metrics["relative_mass_error"], 0)
            self.assertEqual(metrics["valid_coverage"], 0)
            self.assertEqual(raster["values"], [[None]])


class SpatialMLTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.worker = load("spatial-ml-attribution")

    def test_exact_observations_and_positive_unsampled_variance(self):
        fixture = OPERATORS / "spatial-ml-attribution/kriging.json"
        data = json.loads(fixture.read_text())
        for model in ("exponential", "spherical"):
            with self.subTest(model=model):
                value, _ = invoke(self.worker, data, {"mode": "kriging", "variogram": model})
                self.assertEqual(sum(row["pairs"] for row in value["variogram"]["empirical"]), 15)
                self.assertGreater(value["variogram"]["sill"], 0)
                predicted = value["predictions"]
                self.assertEqual([(p["prediction"], p["variance"]) for p in predicted[:2]], [(2, 0), (6, 0)])
                self.assertTrue(all(p["variance"] > 0 for p in predicted[2:]))
        data["values"] = [11] * len(data["coordinates"])
        value, _ = invoke(self.worker, data, {"mode": "kriging"})
        self.assertTrue(all(p["prediction"] == 11 and p["variance"] == 0 for p in value["predictions"]))

    def test_blocked_cv_permutation_rank_and_monotone_pdp(self):
        fixture = OPERATORS / "spatial-ml-attribution/attribution.json"
        data = json.loads(fixture.read_text())
        value, _ = invoke(self.worker, data, {"mode": "attribution"})
        self.assertEqual(value, self.worker.attribution(data))
        self.assertGreater(value["cv"]["R2"], 0.95)
        self.assertLess(value["fit"]["RMSE"], 0.7)
        top, runner_up = value["feature_importances"][:2]
        self.assertEqual(top["feature"], "signal")
        self.assertGreater(top["importance"], runner_up["importance"] + 10)
        pdp = next(p for p in value["pdp"] if p["feature"] == "signal")
        self.assertEqual(len(pdp["grid_values"]), len(pdp["average"]))
        self.assertTrue(all(b >= a - 0.1 for a, b in zip(pdp["average"], pdp["average"][1:])))
        self.assertGreater(pdp["average"][-1] - pdp["average"][0], 25)


class ScientificCodecTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.worker = load("cf-qa-scientific-codec")

    def test_qa_unpack_and_gdal_readback_for_both_containers(self):
        import numpy as np
        from scientific_grid import configure, metadata, read_band, read_grid

        expected = np.array([[261.5, 260.5, np.nan, 258.5], [257.5, np.nan, np.nan, np.nan], [np.nan, np.nan, 251.5, 250.5]])
        configure()
        for name, fmt in [("sensor.nc", "netcdf"), ("sensor.h5", "hdf5")]:
            with self.subTest(format=fmt), TemporaryDirectory(prefix=".unit-") as directory:
                source = LIBRARY / "codecs" / "cf-qa-scientific-codec" / name
                request = {
                    "protocol": "gis.extension.invoke.v1", "kind": "codec", "inputs": {"source": str(source)},
                    "output_dir": directory, "params": {"qa_variable": "quality", "bit_offset": 2, "bit_width": 2,
                                                        "keep_codes": [1]},
                    "decode": {"format": fmt, "variable": "temperature", "time_slice": 1, "crs": "EPSG:4326",
                               "target_grid": "native", "level": "none", "max_decompressed_bytes": 4096, "max_chunks": 2},
                }
                result = self.worker.run(request)
                self.assertEqual(result["value"]["valid_pixels"], 6)
                self.assertTrue(result["value"]["readback_verified"])
                with read_grid(Path(directory) / result["files"][0]) as raster:
                    size, transform, crs, bands = metadata(raster)
                    self.assertEqual(size, (4, 3))
                    self.assertEqual(transform.to_gdal(), (7.5, 1, 0, 43.5, 0, -1))
                    self.assertEqual(crs.to_epsg(), 4326)
                    self.assertEqual(bands[0][:2], (np.dtype("float64"), (64, 64)))
                    self.assertTrue(np.isnan(bands[0][2]))
                    np.testing.assert_array_equal(read_band(raster, 1, 0, 0, 4, 3), expected)
                request["decode"]["max_chunks"] = 1
                with self.assertRaisesRegex(ValueError, "chunk limit"):
                    self.worker.run(request)
