"""Verify tie-point measurements from the written CSV."""
import csv
import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np


spec = importlib.util.spec_from_file_location('solver_worker', Path(__file__).resolve().parents[1] / 'src/backend.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class SolverContractTests(unittest.TestCase):
    def test_reopens_tie_points_and_rejects_false_residuals(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'points.csv'
            corners = [(x, y) for x in (5, 30, 55, 80) for y in (5, 30, 55, 80)]
            transform = np.array([[1, 0, 2], [0, 1, 3], [0, 0, 1]])

            def write(error):
                with path.open('w', newline='') as file:
                    writer = csv.writer(file)
                    writer.writerow(worker.FIELDS)
                    for i, (x, y) in enumerate(corners):
                        writer.writerow((i, i, x, y, x + 2, y + 3, 4, error, error))

            write(0)
            grid, residual = worker.inspect_tie_points(np, path, transform, [(100, 100), (100, 100)], len(corners))
            self.assertEqual(grid, [16, 16])
            self.assertEqual(residual, {'p50': 0, 'p95': 0, 'max': 0})
            write(1)
            with self.assertRaisesRegex(worker.Refusal, 'OUTPUT_QC_FAILED'):
                worker.inspect_tie_points(np, path, transform, [(100, 100), (100, 100)], len(corners))
