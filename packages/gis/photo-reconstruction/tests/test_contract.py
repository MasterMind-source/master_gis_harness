"""Exercise calibration-domain and observation-remapping checks."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

import numpy as np


spec = importlib.util.spec_from_file_location('reconstruction_worker', Path(__file__).resolve().parents[1] / 'src/backend.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CalibrationTests(unittest.TestCase):
    def test_simple_radial_requires_an_invertible_sensor_domain(self):
        worker.validate_radial_domain(100, 100, 100, 50, 50, -0.05)
        with self.assertRaisesRegex(worker.Refusal, 'INVALID_MODEL'):
            worker.validate_radial_domain(100, 100, 5, 50, 50, -0.5)

    def test_distorted_and_prepared_pixels_describe_the_same_ray(self):
        before = SimpleNamespace(model=SimpleNamespace(name='SIMPLE_RADIAL'), params=(100, 40, 50, -0.2))
        after = SimpleNamespace(params=(120, 200, 70, 80))
        prepared = np.array([[130, 130], [70, 80]])
        # The first ray is (0.5, 0.25). Its radial multiplier is 0.9375.
        original = np.array([[86.875, 73.4375], [40, 50]])
        np.testing.assert_allclose(worker.remap_error(np, before, after, original, prepared), [0, 0])
        original[1, 0] += 1
        np.testing.assert_allclose(worker.remap_error(np, before, after, original, prepared), [0, 1])
