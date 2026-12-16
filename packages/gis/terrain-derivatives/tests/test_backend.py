"""Run against the built package or the local source tree."""
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / ('lib' if (root / 'lib/backend.py').exists() else 'src')))
import backend as worker
from files import Refusal


class TerrainTests(unittest.TestCase):
    def test_partial_tiles(self):
        tiles = list(worker.windows(513, 257))
        self.assertEqual(sum(w*h for x, y, w, h in tiles), 513*257)
        self.assertEqual(tiles[-1], (512, 256, 1, 1))

    def test_traversal(self):
        with self.assertRaises(Refusal):
            worker.tiff_path('../bad.tif')

    def test_grid_budget(self):
        from osgeo import gdal
        data = gdal.GetDriverByName('MEM').Create('', 513, 512, 1)
        with self.assertRaisesRegex(Refusal, 'maxCells'):
            worker.projected_grid(data, 262144)


if __name__ == '__main__':
    unittest.main()
