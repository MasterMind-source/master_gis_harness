"""Independent DSM backend checks against the real PDAL/GDAL installation."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from osgeo import gdal


PACKAGE = Path(__file__).resolve().parents[1]
BACKEND = PACKAGE / 'src' / 'backend.py'
FIXTURE = PACKAGE / 'tests' / 'fixture.mjs'
LIMITS = {'maxFileBytes': 16 * 1024 * 1024, 'maxCells': 10_000, 'maxOutputBytes': 16 * 1024 * 1024, 'timeoutMs': 30_000}


def workspace(tmp_path):
    root = Path(tmp_path) / 'workspace'; (root / 'out').mkdir(parents=True)
    source = root / 'source.las'; subprocess.run(['node', str(FIXTURE), str(source)], check=True)
    return root, source


def invoke(root, request):
    private = root.parent / 'private'; private.mkdir(exist_ok=True)
    job = private / 'job.json'
    job.write_text(json.dumps({'request': request, 'root': str(root), 'pdalBinary': '/usr/bin/pdal', 'pdalVersion': '2.9.3', 'limits': LIMITS, 'identity': {'sessionId': 'backend-session', 'callId': 'backend-call'}}))
    env = {'PATH': '/usr/bin', 'HOME': str(private), 'TMPDIR': str(private), 'LC_ALL': 'C'}
    process = subprocess.run([sys.executable, '-I', '-B', str(BACKEND), '--job', str(job)], cwd=private, env=env, text=True, capture_output=True, timeout=60)
    try: value = json.loads(process.stdout)
    except json.JSONDecodeError as error: raise AssertionError(f'worker stdout={process.stdout!r} stderr={process.stderr!r}') from error
    return process.returncode, value


REQUEST = {'operation': 'dsm', 'input': 'source.las', 'output': 'out/dsm.tif', 'crs': 'EPSG:32650', 'bounds': [0, 0, 10, 10], 'resolution': 1, 'radius': 1}


class BackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='pointcloud-surface-backend-')
        self.root, self.source = workspace(self.tmp.name)

    def tearDown(self): self.tmp.cleanup()

    def test_real_pdal_dsm_grid_and_max_cell(self):
        before = self.source.read_bytes(); code, result = invoke(self.root, REQUEST)
        self.assertEqual(code, 0, result); self.assertTrue(result['success']); self.assertTrue(result['qc']['readbackPassed'])
        ds = gdal.Open(str(self.root / REQUEST['output'])); self.assertEqual((ds.RasterXSize, ds.RasterYSize), (10, 10)); self.assertEqual(ds.GetGeoTransform(), (0.0, 1.0, 0.0, 10.0, 0.0, -1.0))
        values = ds.GetRasterBand(1).ReadAsArray(); self.assertEqual(values[9, 0], 20); self.assertEqual(values[5, 4], 7); self.assertEqual(values[1, 8], 9); self.assertEqual(int(np.count_nonzero(values != -9999)), 4); ds = None
        self.assertEqual(self.source.read_bytes(), before); self.assertEqual(result['output']['sha256'], hashlib.sha256((self.root / REQUEST['output']).read_bytes()).hexdigest())


    def test_refusals_publish_nothing(self):
        for bad, expected in [({**REQUEST, 'input': '../source.las'}, 'PATH_DENIED'), ({**REQUEST, 'crs': 'EPSG:4326'}, 'CRS_UNVERIFIED'), ({**REQUEST, 'bounds': [0, 0, 0, 10]}, 'INVALID_ARGUMENT'), ({**REQUEST, 'operation': 'dtm'}, 'INVALID_ARGUMENT')]:
            returncode, result = invoke(self.root, bad); self.assertEqual(returncode, 2); self.assertEqual(result['code'], expected); self.assertFalse((self.root / 'out' / 'dsm.tif').exists())


    def test_no_overwrite(self):
        (self.root / 'out' / 'dsm.tif').write_bytes(b'occupied'); returncode, result = invoke(self.root, REQUEST)
        self.assertEqual(returncode, 2); self.assertEqual(result['code'], 'OUTPUT_EXISTS'); self.assertEqual((self.root / 'out' / 'dsm.tif').read_bytes(), b'occupied')


if __name__ == '__main__': unittest.main()
