"""Run against the built package or the local source tree."""
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / ('lib' if (root / 'lib/backend.py').exists() else 'src')))
import backend as worker
from files import Refusal


class BasinTests(unittest.TestCase):
    def test_reverse(self):
        import numpy as np
        d = np.array([[1, 1, 0], [64, 64, 64]])
        valid = d != 255
        basin = worker.catchment(d, valid, 0, 1)
        self.assertEqual(basin.tolist(), [[True, True, False], [True, True, False]])

    def test_cycle(self):
        import numpy as np
        d = np.array([[1, 16]])
        with self.assertRaisesRegex(Refusal, 'accumulation'):
            worker.verify_graph(d, np.ones_like(d), np.array([[2, 2]]), d != 255)

    def test_versions(self):
        self.assertEqual(len(worker.flow_members('1.0.0')), 3)
        self.assertEqual(len(worker.flow_members('1.1.0')), 5)
        with self.assertRaises(Refusal):
            worker.flow_members('2.0.0')

    def test_path(self):
        with self.assertRaises(Refusal):
            worker.safe_path('../manifest.json', 'manifest.json')


if __name__ == '__main__':
    unittest.main()
