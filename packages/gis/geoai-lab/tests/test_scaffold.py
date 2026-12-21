"""Execute the CPU templates against synthetic projected raster and point fixtures."""
import ast
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from shapely.geometry import Point, box, mapping

from gis_geoai_kit.scaffold import cap_threads
from gis_geoai_kit.split import assert_isolated, spatial_block_split

GENERATED = os.environ.get("GEOAI_GENERATED_TEMPLATES")


class ScaffoldTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix="geoai-scaffold-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "input"
        self.assets = self.source / "assets"
        self.assets.mkdir(parents=True)
        self.output = self.root / "output"
        self.output.mkdir()

    def write_json(self, name, data):
        (self.assets / name).write_text(json.dumps(data), encoding="utf-8")

    def read_result(self, name):
        return json.loads((self.output / name).read_text(encoding="utf-8"))

    def run_template(self, name, config, *, error=None):
        if GENERATED:
            script = Path(GENERATED) / (name + ".py")
            code = script.read_text(encoding="utf-8")
            ast.parse(code, filename=script.name)
            self.assertNotRegex(code.lower(), r"pickle|joblib|torch\.load")
            command = [str(script)]
        else:
            module = "vision" if "tileSize" in config else "tabular"
            command = ["-c", ("import sys, json; from gis_geoai_kit.scaffold import cap_threads; "
                              "cap_threads(dict(OMP_NUM_THREADS=2, OPENBLAS_NUM_THREADS=2, GDAL_NUM_THREADS=2)); "
                              f"from gis_geoai_kit.{module} import run; run(json.loads(sys.argv.pop(1)))"), json.dumps(config)]
        result = subprocess.run([sys.executable, "-B", *command, "--input-root", str(self.source),
                                 "--output-root", str(self.output)], capture_output=True, text=True, timeout=15)
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertEqual(list(self.output.iterdir()), [])
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = (self.output / "metrics.jsonl").read_text(encoding="utf-8").splitlines()
            for line in lines:
                self.assertEqual(set(json.loads(line)), {"step", "name", "value"})

    def vision(self, task):
        raster = np.full((2, 12, 540), 1, dtype=np.float32)
        mask = np.zeros((12, 540), dtype=np.int16)
        mask[3:7, 450:475] = 1
        mask[:, :4] = -1
        scenes = []
        for i in range(5):
            name = f"scene-{i}"
            paths = [f"assets/{name}-before.npy"]
            np.save(self.source / paths[0], raster)
            x = 100 * i + (95 if i == 4 else 12)
            scene = dict(id=name, rasters=paths, affine=[x, 0.13, 0.02, 80, 0.01, -0.12])
            if task == "object_detection":
                scene["objects"] = [dict(label="tree", geometry=mapping(box(450, 3, 475, 7)))]
            else:
                scene["mask"] = f"assets/{name}-mask.npy"
                np.save(self.source / scene["mask"], mask)
                if task == "change_detection":
                    paths.append(f"assets/{name}-after.npy")
                    np.save(self.source / paths[-1], raster + 1)
            scenes.append(scene)
        data = dict(crs="EPSG:3857", scenes=scenes)
        config = dict(task=task, inputPath="assets/vision.json", blockSize=100, buffer=10,
                      seed=42, tileSize=512, tileOverlap=64)
        return data, config

    def check_vision(self, task):
        data, config = self.vision(task)
        self.write_json("vision.json", data)
        self.run_template(task, config)
        output = self.read_result("eval-vision-tiles.json")
        quality = self.read_result("eval-vision-qc.json")
        fit = self.read_result("eval-vision-fit.json")
        self.assertEqual(fit["splitSha256"], sha256((self.output / "eval-holdout-split.json").read_bytes()).hexdigest())
        self.assertEqual(output["split"], self.read_result("eval-holdout-split.json"))
        self.assertEqual({row["split"] for row in fit["scenes"]}, {"train", "val"})
        self.assertNotIn("inputPath", fit)
        self.assertTrue({row["id"] for row in fit["scenes"]}.isdisjoint(
            {row["id"] for row in output["split"]["test"]}))
        assert_isolated(output["split"])
        self.assertEqual(quality["quarantined"], 1)
        self.assertEqual({row["split"] for row in output["scenes"]}, {"train", "val", "test"})
        self.assertEqual(len(output["scenes"]), 4)
        for row in output["scenes"]:
            first, last = row["tiles"]
            self.assertEqual(last["col"], 448)
            self.assertEqual(first["padding"], [0, 0, 0, 500])
            self.assertEqual(last["padding"], [0, 0, 420, 500])
            qc = quality["scenes"][row["id"]]
            self.assertLess(qc["affineRoundtripPx"], 1e-8)
            if task == "object_detection":
                self.assertEqual(qc["labelStitchQc"]["mAP@0.50"], 1)
                self.assertEqual(qc["labelStitchQc"]["matched"], 1)
                ring = last["objects"][0]["geometry"]["coordinates"][0]
                self.assertEqual((min(point[0] for point in ring), max(point[0] for point in ring)), (2, 27))
            else:
                self.assertEqual(qc["classPixels"]["1"], 100)
                self.assertEqual(qc["classPixels"]["-1"], 48)
                self.assertEqual(last["validLabelPixels"], 92 * 12)
                self.assertEqual(len(row["rasters"]), 2 if task == "change_detection" else 1)

    def test_detection_cpu_prep(self):
        self.check_vision("object_detection")

    def test_segmentation_cpu_prep(self):
        self.check_vision("semantic_segmentation")

    def test_change_cpu_prep(self):
        self.check_vision("change_detection")

    def test_change_misaligned_pair(self):
        data, config = self.vision("change_detection")
        np.save(self.source / data["scenes"][0]["rasters"][1], np.ones((2, 13, 540)))
        self.write_json("vision.json", data)
        self.run_template("change_detection", config, error="Use aligned")

    def test_vision_rejects_unsafe_manifest_paths(self):
        data, config = self.vision("object_detection")
        data["scenes"][0]["rasters"][0] = "assets/../scene-0-before.npy"
        self.write_json("vision.json", data)
        self.run_template("object_detection", config, error="Use an assets-relative .npy path")

    def test_vision_rejects_link_and_non_numeric_arrays(self):
        data, config = self.vision("object_detection")
        path = self.source / data["scenes"][0]["rasters"][0]
        actual = path.with_name("alternate.npy")
        path.rename(actual)
        path.symlink_to(actual)
        self.write_json("vision.json", data)
        self.run_template("object_detection", config, error="symlink-free")
        path.unlink()
        with path.open("wb") as file:
            np.lib.format.write_array_header_1_0(file, dict(descr="|O", fortran_order=False, shape=(1, 1)))
        self.run_template("object_detection", config, error="Python objects in dtype")

    def test_nonfinite_raster_fails_before_output(self):
        data, config = self.vision("semantic_segmentation")
        path = self.source / data["scenes"][0]["rasters"][0]
        raster = np.load(path)
        raster[0, 0, 0] = np.inf
        np.save(path, raster)
        self.write_json("vision.json", data)
        self.run_template("semantic_segmentation", config, error="Replace nonfinite image samples")

    def tabular(self, task, estimator):
        rows = [
            dict(id=f"b{i}-p{j}", geometry=mapping(Point(i * 100 + 20 + j, 30)),
                 properties=dict(signal=j, scale=i % 3, response=("positive" if j else "negative")
                                 if task == "classification" else 5 + 20 * j + 2 * (i % 3)))
            for i in range(12) for j in range(2)
        ]
        rows.append(dict(rows[0], id="edge", geometry=mapping(Point(99, 30))))
        config = dict(task=task, estimator=estimator, features=["signal", "scale"], target="response",
                      inputPath="assets/tabular.json", seed=42, blockSize=100, buffer=10, folds=3)
        return dict(crs="EPSG:3857", samples=rows), config

    def check_tabular(self, task, estimator):
        data, config = self.tabular(task, estimator)
        self.write_json("tabular.json", data)
        name = task + "-" + estimator
        self.run_template(name, config)
        plan = self.read_result("eval-tabular-splits.json")
        assert_isolated(plan)
        self.assertEqual([row["id"] for row in plan["quarantine"]], ["edge"])
        result = self.read_result("eval-tabular-metrics.json")
        model = self.read_result("checkpoints-tabular-model.json")
        train = {row["id"] for row in plan["train"]}
        digest = sha256((self.output / "eval-tabular-splits.json").read_bytes()).hexdigest()
        self.assertEqual(model["splitSha256"], digest)
        self.assertEqual(result["splitSha256"], digest)
        self.assertEqual(model["trainingRows"], len(train))
        self.assertEqual(result["seed"], config["seed"])
        self.assertNotIn("test", result)
        random = result["randomCrossValidation"]
        spatial = result["crossValidation"]
        self.assertCountEqual([key for fold in random for key in fold["validationIds"]], train)
        self.assertEqual([len(f["validationIds"]) for f in random], [len(f["validationIds"]) for f in spatial])
        self.assertNotEqual([f["validationIds"] for f in random], [f["validationIds"] for f in spatial])
        metric = "rmse" if task == "regression" else "macroF1"
        diff = sum(a["validation"]["model"][metric] - b["validation"]["model"][metric]
                   for a, b in zip(random, spatial, strict=True)) / len(random)
        self.assertAlmostEqual(result["spatialLeakageDelta"], -diff if task == "regression" else diff)
        self.assertEqual(len(result["crossValidation"]), 3)
        folds = [set(fold["validationIds"]) for fold in result["crossValidation"]]
        self.assertEqual(set.union(*folds), train)
        self.assertEqual(sum(map(len, folds)), len(train))
        cv_blocks = [tuple(block) for fold in result["crossValidation"] for block in fold["validationBlocks"]]
        self.assertEqual(len(set(cv_blocks)), len(cv_blocks))
        self.assertEqual(set(cv_blocks), {tuple(row["block"]) for row in plan["train"]})
        if estimator == "baseline":
            self.assertEqual(model["kind"], "constant")
            self.assertEqual(result["validation"]["model"], result["validation"]["baseline"])
            if task == "classification":
                self.assertEqual(model["value"], "negative")
            else:
                targets = [row["properties"]["response"] for row in data["samples"] if row["id"] in train]
                self.assertAlmostEqual(model["value"], sum(targets) / len(targets))
        elif task == "classification":
            self.assertEqual(model["classes"], ["negative", "positive"])
            self.assertEqual(result["validation"]["model"]["macroF1"], 1.0)
            self.assertEqual(len(model["coefficients"][0]), 2)
        else:
            self.assertLess(result["validation"]["model"]["rmse"], result["validation"]["baseline"]["rmse"])
            self.assertEqual(len(model["coefficients"]), 2)
        if estimator == "scikit-learn":
            for index, feature in enumerate(config["features"]):
                values = [row["properties"][feature] for row in data["samples"] if row["id"] in train]
                self.assertAlmostEqual(model["mean"][index], sum(values) / len(values))
        old_output = self.output
        self.output = self.root / "repeat"
        self.output.mkdir()
        self.run_template(name, config)
        self.assertEqual(sorted(p.name for p in self.output.iterdir()), sorted(p.name for p in old_output.iterdir()))
        for original in old_output.iterdir():
            self.assertEqual(original.read_bytes(), (self.output / original.name).read_bytes())

    def test_classification_baseline(self):
        self.check_tabular("classification", "baseline")

    def test_regression_baseline(self):
        self.check_tabular("regression", "baseline")

    def test_classification_sklearn(self):
        self.check_tabular("classification", "scikit-learn")

    def test_regression_sklearn(self):
        self.check_tabular("regression", "scikit-learn")

    def test_tabular_rejects_unsafe_sample_and_column_values(self):
        data, config = self.tabular("regression", "baseline")
        first = data["samples"][0]
        for key, bad, error in [
            ("id", "../escape", "sample IDs"),
            ("properties", {"signal": "one", "scale": 1, "response": 1}, "every feature column"),
            ("properties", {"signal": 1, "scale": 1, "response": None}, "numeric target"),
            ("geometry", mapping(Point(1, 1, 5)), "finite 2D geometries"),
            ("crs", "EPSG:32650", "common projected metre CRS"),
        ]:
            with self.subTest(key=key, error=error):
                self.write_json("tabular.json", dict(data, samples=[dict(first, **{key: bad}), *data["samples"][1:]]))
                self.run_template("regression-baseline", config, error=error)

    def test_tabular_requires_metric_crs_and_enough_spatial_folds(self):
        data, config = self.tabular("regression", "baseline")
        self.write_json("tabular.json", dict(data, crs="EPSG:4326"))
        self.run_template("regression-baseline", config, error="Use a projected metre CRS")
        self.write_json("tabular.json", dict(data, samples=data["samples"][:6]))
        self.run_template("regression-baseline", config, error="at least 4 non-empty spatial blocks")
        self.write_json("tabular.json", dict(data, samples=data["samples"][:10]))
        self.run_template("regression-baseline", config, error="at least 4 non-empty spatial blocks")

    def test_holdout_and_quarantine_need_no_properties_or_test_asset(self):
        data, config = self.tabular("regression", "baseline")
        plan = spatial_block_split([dict(row, image_id="table") for row in data["samples"]],
                                   crs=data["crs"], block_size=100, buffer=10, seed=42)
        hidden = {row["id"] for group in ("test", "quarantine") for row in plan[group]}
        for row in data["samples"]:
            if row["id"] in hidden:
                del row["properties"]
        data["testPath"] = "assets/missing-test.json"
        self.write_json("tabular.json", data)
        self.run_template("regression-baseline", config)
        self.assertNotIn("test", self.read_result("eval-tabular-metrics.json"))
        self.assertEqual(self.read_result("eval-tabular-splits.json")["test"],
                         json.loads(json.dumps(plan["test"])))

    def test_quarantined_fourth_block_does_not_qualify(self):
        rows = [dict(image_id="a", id=str(i), geometry=mapping(Point(x, 30)))
                for i, x in enumerate([20, 25, 120, 220, 301])]
        with self.assertRaisesRegex(ValueError, "at least 4 non-empty spatial blocks.*got 3"):
            spatial_block_split(rows, crs=3857, block_size=100, buffer=10)

    def test_thread_caps_respect_the_runner_environment(self):
        with patch.dict(os.environ, {"OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "32",
                                    "GDAL_NUM_THREADS": "ALL_CPUS", "MKL_NUM_THREADS": "2"}, clear=True):
            cap_threads(dict(OMP_NUM_THREADS=4, OPENBLAS_NUM_THREADS=3, GDAL_NUM_THREADS=2))
            for key, value in dict(OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="3", GDAL_NUM_THREADS="1",
                                   MKL_NUM_THREADS="2", BLIS_NUM_THREADS="3", RAYON_NUM_THREADS="4").items():
                self.assertEqual(os.environ[key], value)


if __name__ == "__main__":
    unittest.main()
