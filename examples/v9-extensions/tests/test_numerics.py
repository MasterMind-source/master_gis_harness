"""Numerical edge cases exercised against the example payload entrypoints."""
import csv
import importlib.util
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


EXAMPLES = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, EXAMPLES / name / "payload" / "worker.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


TIME_SERIES = load("long-term-time-series")
VALIDATION = load("spatiotemporal-validation")
MATCH_PARAMS = {"time_tolerance_seconds": 10, "radius_m": 2000, "weighting": "nearest"}


def invoke(worker, data, params):
    with TemporaryDirectory(dir=EXAMPLES, prefix=".unit-") as directory:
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
