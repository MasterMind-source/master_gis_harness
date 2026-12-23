"""Run against the built package or the local source tree."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / ('lib' if (root / 'lib/backend.py').exists() else 'src')))
import backend as worker
from files import Refusal


class FlowTests(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec('pysheds'), 'PySheds backend required')
    def test_worker_disables_jit_before_loading_pysheds(self):
        worker_path = Path(worker.__file__).resolve()
        from osgeo import gdal
        with tempfile.TemporaryDirectory() as scratch:
            job = Path(scratch) / 'job.json'
            job.write_text(json.dumps({
                'limits': {'memoryBytes': 2 ** 31, 'maxOutputBytes': 65536, 'maxFileBytes': 65536},
                'pyshedsVersion': '0.5', 'gdalVersion': gdal.VersionInfo('RELEASE_NAME'),
                'tool': worker.TOOL, 'args': {},
            }))
            env = {**os.environ, 'NUMBA_DISABLE_JIT': '0', 'OPENBLAS_NUM_THREADS': '1',
                   'OMP_NUM_THREADS': '1', 'NUMEXPR_NUM_THREADS': '1', 'NUMBA_NUM_THREADS': '1',
                   'NUMBA_CACHE_DIR': scratch}
            completed = subprocess.run([sys.executable, '-IB', str(worker_path), '--job', str(job)],
                                       cwd=scratch, env=env, check=True, capture_output=True, timeout=30)
        self.assertEqual(json.loads(completed.stdout)['code'], 'INPUT', completed.stdout)

    def test_flagged_perimeter_excludes_nodata_and_counts_interior(self):
        import numpy as np
        flags = np.zeros((224, 224), dtype='uint8')
        flags[[0, -1], :] = 2
        flags[:, [0, -1]] = 3
        flags[1:-1, 1:-1].flat[:2427] = 2
        flags[-2, -2] = 255
        self.assertEqual(worker.boundary_counts(flags), {
            'potentiallyTruncatedCells': 3319, 'edgeCells': 892, 'interiorCells': 2427,
        })

    def test_over_budget(self):
        from osgeo import gdal
        gdal.UseExceptions()
        with gdal.GetDriverByName('MEM').Create('', 513, 512, 1) as data:
            with self.assertRaisesRegex(Refusal, 'maxCells'):
                worker.dem_grid(data, 999999)

    def test_invalid_recurrence(self):
        import numpy as np
        d = np.array([[1, 0]])
        valid = np.ones_like(d, dtype=bool)
        with self.assertRaisesRegex(Refusal, 'Accumulation'):
            worker.quality_check(d, np.ones_like(d, dtype='uint32'), valid, valid, valid, d)

    def test_absolute_path(self):
        with self.assertRaises(Refusal):
            worker.input_path('/tmp/outside.tif')


if __name__ == '__main__':
    unittest.main()
