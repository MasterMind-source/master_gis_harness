"""CPU preparation and holdout readback for reviewed pixel regression."""
from hashlib import file_digest
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

from gis_geoai_kit import vision

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sandbox-runner" / "host"))
from static_eval import test_ids as holdout_ids, unique_pixels


class PixelRegressionTest(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(TemporaryDirectory()))
        self.root = base / "in"
        self.assets = self.root / "assets"
        self.assets.mkdir(parents=True)
        self.output = base / "out"
        self.output.mkdir()
        self.config = dict(task="continuous_regression", unit="K", inputPath="assets/vision.json",
                           blockSize=80, buffer=2, seed=13, tileSize=64, tileOverlap=16)
        col, row = np.meshgrid(-2 + 3 * (np.arange(55) + 0.5), 162 - 3 * (np.arange(55) + 0.5))
        self.x, self.y = col, row
        self.labels = (col + row * 2).astype(np.float32)
        self.features = np.stack((2 * self.labels + 3, 500 - self.labels))
        self.mask = np.ones(self.labels.shape, dtype=np.uint8)
        native = [-2, 3, 0, 162, 0, -3]
        self.scene = dict(id="region", affine=[0, 1, 0, 160, 0, -1], width=160, height=160,
                          rasters=[dict(path="assets/bands.npy", affine=native)],
                          labels=dict(path="assets/target.npy", affine=native, nodata=-9999),
                          mask="assets/valid.npy")

    def prepare(self):
        for name, values in (("bands", self.features), ("target", self.labels), ("valid", self.mask)):
            np.save(self.assets / f"{name}.npy", values, allow_pickle=False)
        (self.assets / "vision.json").write_text(json.dumps(dict(crs="EPSG:32650", scenes=[self.scene])))
        with patch.object(vision, "roots", return_value=(self.root, self.output)):
            vision.run(self.config)
        return self

    def read(self, name):
        return json.loads((self.output / name).read_text())

    def array(self, group, role):
        return np.load(self.output / f"eval-{group}-{role}.npy", allow_pickle=False)

    def hashes(self, prefix):
        return {p.name: p.read_bytes() for p in self.output.glob(prefix + "*")}

    def test_holdout_has_exact_roles_and_unique_source_pixel_offsets(self):
        self.prepare()
        contract = self.read("eval-vision-holdout.json")
        self.assertEqual((contract["task"], contract["unit"]), ("continuous_regression", "K"))
        expected = dict(split=".json", rasters=".npy", labels=".npy", mask=".npy", windows=".json")
        self.assertEqual(contract["holdout"].keys(), expected.keys())
        for role, suffix in expected.items():
            with (self.output / f"eval-holdout-{role}{suffix}").open("rb") as stream:
                self.assertEqual(contract["holdout"][role],
                                 dict(path=f"holdout/{role}{suffix}", sha256=file_digest(stream, "sha256").hexdigest()))

        split = self.read("eval-holdout-split.json")
        ids = holdout_ids(split, False)
        windows = self.read("eval-holdout-windows.json")
        rasters, labels, mask = (self.array("holdout", role) for role in ("rasters", "labels", "mask"))
        self.assertEqual(rasters.shape, (4, 2, 64, 64))
        self.assertEqual(labels.shape, (4, 64, 64))
        self.assertEqual(mask.shape, labels.shape)
        self.assertEqual((rasters.dtype, labels.dtype, mask.dtype), ("float32", "float32", "uint8"))
        self.assertTrue(np.isfinite(rasters).all() and np.isfinite(labels).all())
        self.assertEqual(set(np.unique(mask)), {0, 1})
        self.assertTrue(all(w.keys() == {"id", "row", "col"} and w["row"] >= 0 and w["col"] >= 0 for w in windows))
        self.assertTrue(any(w["row"] > 0 and w["col"] > 0 for w in windows))
        unique = sum(int(selected.sum()) for _, selected in unique_pixels(windows, labels, mask, ids))
        self.assertGreater(unique, 0)
        self.assertLess(unique, int(mask.sum()))
        for tile, w in enumerate(windows):
            start = w["row"], w["col"]
            np.testing.assert_array_equal(labels[tile][mask[tile] == 0], 0)
            np.testing.assert_array_equal(rasters[tile][:, mask[tile] == 0], 0)
            # Far from the crop edge the linear slope must survive bilinear upsampling.
            row, col = start[0] + 10, start[1] + 10
            expected_label = col + .5 + 2 * (160 - row - .5)
            self.assertEqual(mask[tile, 10, 10], 1)
            self.assertAlmostEqual(float(labels[tile, 10, 10]), expected_label, places=4)
            self.assertAlmostEqual(float(rasters[tile, 0, 10, 10]), 2 * expected_label + 3, places=4)

        fit = self.read("eval-vision-fit.json")
        self.assertEqual(set(fit), {"task", "crs", "unit", "tileSize", "tileOverlap", "assetSha256", "splitSha256", "train", "val"})
        self.assertEqual(fit["unit"], contract["unit"])
        self.assertEqual(fit["splitSha256"], contract["holdout"]["split"]["sha256"])
        self.assertEqual(fit["val"]["windows"], "eval/val-windows.json")
        with (self.output / "eval-val-windows.json").open("rb") as stream:
            self.assertEqual(fit["assetSha256"]["eval/val-windows.json"], file_digest(stream, "sha256").hexdigest())
        val_windows = self.read("eval-val-windows.json")
        self.assertEqual(len(val_windows), len(self.array("val", "mask")))
        self.assertEqual({w["id"] for w in val_windows}, {row["id"] for row in split["val"]})
        for group in ("train", "val"):
            for role in ("rasters", "labels", "mask"):
                path = f"eval/{group}-{role}.npy"
                self.assertEqual(fit[group][role], path)
                with (self.output / path.replace("/", "-")).open("rb") as stream:
                    self.assertEqual(fit["assetSha256"][path], file_digest(stream, "sha256").hexdigest())
        self.assertEqual(set(fit["assetSha256"]), set(fit["train"].values()) | set(fit["val"].values()))

    def test_nearest_label_mask_and_nodata_use_native_pixel_footprints(self):
        self.prepare()
        features = self.array("holdout", "rasters")[0]
        w = self.read("eval-holdout-windows.json")[0]
        x, y = w["col"] + 25.5, 160 - w["row"] - 25.5
        r, c = int((162 - y) // 3), int((x + 2) // 3)
        self.mask[r, c] = 0
        self.labels[r, c + 2] = -9999
        self.features[0, r, c + 4] = np.nan
        self.output = self.output.parent / "masked"
        self.output.mkdir()
        self.prepare()
        mask = self.array("holdout", "mask")[0]
        labels = self.array("holdout", "labels")[0]
        np.testing.assert_array_equal(features[1], self.array("holdout", "rasters")[0, 1])
        invalid = np.zeros(mask.shape, dtype=bool)
        for col in (c, c + 2, c + 4):
            top, left = 160 - (162 - 3 * r) - w["row"], -2 + 3 * col - w["col"]
            invalid[top:top + 3, left:left + 3] = True
            self.assertEqual(mask[top + 1, left - 1], 1)
            self.assertEqual(mask[top + 1, left + 3], 1)
        self.assertEqual(int(mask[invalid].sum()), 0)
        self.assertEqual(int(labels[invalid].sum()), 0)

    def test_holdout_and_cross_boundary_coarse_pixels_cannot_change_fit_inputs(self):
        self.prepare()
        plan = self.read("eval-holdout-split.json")
        before = self.hashes("eval-")
        i, j = plan["test"][0]["block"]
        in_test = ((self.x - 1.5 >= i * 80 + 1) & (self.x + 1.5 <= (i + 1) * 80 - 1) &
                   (self.y - 1.5 >= j * 80 + 1) & (self.y + 1.5 <= (j + 1) * 80 - 1))
        crosses = (np.abs(self.x - 80) < 1.5) | (np.abs(self.y - 80) < 1.5)
        self.assertTrue(in_test.any() and crosses.any())
        self.features[:, in_test | crosses] += 10000
        self.labels[in_test | crosses] += 20000
        self.output = self.output.parent / "changed"
        self.output.mkdir()
        self.prepare()
        after = self.hashes("eval-")
        for group in ("eval-train-", "eval-val-", "eval-vision-fit", "eval-holdout-split", "eval-holdout-windows"):
            self.assertEqual({k: v for k, v in before.items() if k.startswith(group)}, self.hashes(group))
        self.assertNotEqual(before["eval-holdout-rasters.npy"], after["eval-holdout-rasters.npy"])
        self.assertNotEqual(before["eval-holdout-labels.npy"], after["eval-holdout-labels.npy"])

        self.features[:, in_test] -= 10000
        self.labels[in_test] -= 20000
        self.output = self.output.parent / "boundary"
        self.output.mkdir()
        self.prepare()
        self.assertEqual(before, self.hashes("eval-"))

    def test_insufficient_effective_blocks_fail_before_interpolation_or_publication(self):
        self.scene["width"] = 80
        with patch.object(vision, "_warp_regression") as warp, self.assertRaisesRegex(ValueError, "4 non-empty"):
            self.prepare()
        warp.assert_not_called()
        self.assertEqual(list(self.output.iterdir()), [])

    def test_invalid_mask_aborts_without_publishing_fit_or_holdout(self):
        self.mask[:] = 2
        with self.assertRaisesRegex(ValueError, "only 0 and 1"):
            self.prepare()
        self.assertEqual(list(self.output.iterdir()), [])

    def test_a_nodata_training_block_does_not_count_toward_the_minimum(self):
        self.prepare()
        i, j = self.read("eval-holdout-split.json")["train"][0]["block"]
        self.mask[(self.x >= i * 80) & (self.x < (i + 1) * 80) &
                  (self.y >= j * 80) & (self.y < (j + 1) * 80)] = 0
        self.output = self.output.parent / "nodata"
        self.output.mkdir()
        with self.assertRaisesRegex(ValueError, "4 non-empty"):
            self.prepare()
        self.assertEqual(list(self.output.iterdir()), [])
