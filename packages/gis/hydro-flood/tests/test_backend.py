"""Exercise GRASS depth computation and GDAL readback using temporary DEMs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from osgeo import gdal

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from backend import MAX_CELLS, read_dem, Refusal
from dem import create, GRID


class FloodTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.workspace = root / 'workspace'
        self.workspace.mkdir()
        self.scratch = root / 'scratch'
        self.scratch.mkdir()
        self.source = self.workspace / 'basin.tif'
        self.job = {
            'tool': 'hydro.flood_scenario', 'root': str(self.workspace), 'trustedRoots': [str(self.workspace)],
            'grassBinary': shutil.which('grass'), 'gdalVersion': gdal.VersionInfo('RELEASE_NAME'), 'context': {'sessionId': 'session', 'callId': 'flood'},
            'limits': {'maxFileBytes': 1 << 20, 'maxOutputBytes': 1 << 20, 'maxCells': 64, 'timeoutMs': 20000, 'memoryBytes': 2 ** 31},
            'args': {
                'model': 'connected_static_water_level', 'dem': self.source.name, 'target_water_level': 10,
                'vertical_reference': {'vertical_unit': 'm', 'vertical_datum': 'local',
                                       'horizontal_crs': 'EPSG:32632', 'source_ref': 'fixture'},
                'seed': {'x': GRID[0] + 15, 'y': GRID[3] - 15, 'crs': 'EPSG:32632', 'source_ref': 'survey'},
                'neighbourhood': 'eight_connected', 'mask_policy': 'preserve_dem_valid_mask',
                'output_dir': 'result', 'resource_profile': 'deployment_default',
            },
        }
        saved = Path.cwd()
        try:
            os.chdir(self.workspace)
            create('basin')
        finally:
            os.chdir(saved)

    def test_diagonal_component_and_depth_are_reopened(self):
        self.assertIsNotNone(self.job['grassBinary'])
        jobfile = self.scratch / 'job.json'
        jobfile.write_text(json.dumps(self.job))
        worker = Path(__file__).resolve().parents[1] / 'src/backend.py'
        proc = subprocess.run([sys.executable, '-B', str(worker), '--job', str(jobfile)],
                              cwd=self.scratch, check=True, capture_output=True, text=True, timeout=30)
        receipt = json.loads(proc.stdout)
        self.assertTrue(receipt['success'], receipt)
        self.assertEqual(receipt['summary'], {
            'validCellCount': 48, 'wettedCellCount': 4, 'wettedAreaM2': 400, 'maxDepth': 6, 'depthUnit': 'm',
        })
        self.assertTrue(receipt['qc']['boundaryTruncated'])
        for artifact in receipt['outputs'].values():
            data = (self.workspace / artifact['path']).read_bytes()
            self.assertEqual(artifact['sha256'], hashlib.sha256(data).hexdigest())
        with gdal.Open(str(self.workspace / 'result/depth.tif')) as raster:
            pixels = raster.GetRasterBand(1).ReadAsArray()
            np.testing.assert_array_equal(pixels[1, 1:3], [6, 2])
            self.assertEqual(pixels[2, 3], 0.5)
            self.assertEqual(pixels[3, 5], -9999)
        qc = json.loads((self.workspace / 'result/qc.json').read_text())
        self.assertEqual(qc, receipt['qc'])
        manifest = json.loads((self.workspace / 'result/manifest.json').read_text())
        self.assertEqual(manifest['rasters']['relativeDepth'], receipt['outputs']['relativeDepth'])

    def test_refuses_oversize_rotated_south_up_and_missing_datum(self):
        for datum in (None, '', 'unknown'):
            with self.assertRaisesRegex(Refusal, 'named vertical datum'):
                read_dem(self.source, MAX_CELLS, datum)
        for grid in [(500000, 30, 1, 4500000, 0, -30), (500000, 30, 0, 4500000, 0, 30),
                     (500000, 30, 0, 4500000, 0, -20)]:
            with gdal.Open(str(self.source), gdal.GA_Update) as raster:
                raster.SetGeoTransform(grid)
            with self.assertRaisesRegex(Refusal, 'north-up square-pixel'):
                read_dem(self.source, MAX_CELLS, 'EGM2008')
        with gdal.GetDriverByName('GTiff').Create(str(self.source), 4097, 4096, 1, gdal.GDT_Float32,
                                                 options=['SPARSE_OK=YES']) as raster:
            raster.SetGeoTransform(GRID)
        with self.assertRaisesRegex(Refusal, 'outside the supported domain'):
            read_dem(self.source, MAX_CELLS, 'EGM2008')
        self.assertFalse((self.workspace / 'result').exists())

    def test_refuses_scaled_elevation_and_conflicting_datum(self):
        with gdal.Open(str(self.source), gdal.GA_Update) as raster:
            raster.SetMetadataItem('VERTICAL_DATUM', 'fixture-datum')
            raster.GetRasterBand(1).SetScale(0.1)
        with self.assertRaisesRegex(Refusal, 'stored directly'):
            read_dem(self.source, 64, 'fixture-datum')
        with gdal.Open(str(self.source), gdal.GA_Update) as raster:
            raster.GetRasterBand(1).SetScale(1)
        with self.assertRaisesRegex(Refusal, 'vertical datum'):
            read_dem(self.source, 64, 'other-datum')
        self.assertFalse((self.workspace / 'result').exists())


if __name__ == '__main__':
    unittest.main()
