"""Exercise worker cache setup against the installed GDAL library without publishing files."""
import os
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import patch

from osgeo import gdal

GIS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(GIS / 'sandbox-runner/host'))
from thread_env import thread_env


class WorkerCache(unittest.TestCase):
    def setUp(self):
        self.addCleanup(gdal.SetCacheMax, gdal.GetCacheMax())

    def check_cache(self, package, operation, maximum, refusal):
        backend = runpy.run_path(str(GIS / package / 'src/backend.py'))
        for grant in (16, 8, 64):
            with self.subTest(grant=grant), patch.dict(os.environ, thread_env(512 << 20, cache=grant)):
                gdal.SetCacheMax(grant << 20)
                with self.assertRaises(backend['Refusal']) as error:
                    operation(backend)
                self.assertEqual(error.exception.code, refusal)
                self.assertEqual(gdal.GetCacheMax(), min(maximum, grant) << 20)

    def test_io_convert(self):
        request = dict(items=[dict(id='one', profile='raster_envi_remote_to_gtiff', input='in.dat', outputStem='out')],
                       outputDir='result', lossPolicy='reject', failurePolicy='atomic_batch')
        self.check_cache('io-convert', lambda backend: backend['run_batch'](request, '.', 'session', 'call'),
                         32, 'PATH_DENIED')

    def test_raster_algebra(self):
        self.check_cache('raster-algebra', lambda backend: backend['operate']({'limits': {}}, None),
                         16, 'RESOURCE_LIMIT')


if __name__ == '__main__':
    unittest.main()
