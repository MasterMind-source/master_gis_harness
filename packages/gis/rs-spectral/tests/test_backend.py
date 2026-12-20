"""Exercise spectral formulas and readback across full and partial output tiles."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from osgeo import gdal, osr


SRC = Path(__file__).resolve().parents[1] / 'src'
SPEC = importlib.util.spec_from_file_location('spectral_backend', SRC / 'backend.py')
backend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backend)
LIMITS = json.loads((SRC / 'backend-profile.json').read_text())['limits']


class SpectralWindowsTest(unittest.TestCase):
    def test_formulas_counts_and_partial_tiles(self):
        gdal.UseExceptions()
        width, height = 773, 519
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(3857)
        original_read = gdal.Band.ReadAsArray
        for index, role, expected in [('ndvi', 'red', .5), ('NDWI_MCFEETERS', 'green', -.5)]:
            with self.subTest(index=index), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                raster = root / 'reflectance.tif'
                with gdal.GetDriverByName('GTiff').Create(
                    str(raster), width, height, 2, gdal.GDT_Float32, options=['TILED=YES']
                ) as ds:
                    ds.SetGeoTransform((0, 1, 0, height, 0, -1))
                    ds.SetSpatialRef(srs)
                    for number, description, fill in [(1, role, .25), (2, 'nir', .75)]:
                        band = ds.GetRasterBand(number)
                        band.SetDescription(description)
                        band.SetUnitType('1')
                        band.SetNoDataValue(-9999)
                        band.Fill(fill)
                    band.WriteArray(np.array([[-9999, -.25]], dtype=np.float32), 255, 256)
                visited = set()

                def bounded_read(band, x, y, cols, rows):
                    self.assertTrue(0 < cols <= 256 and 0 < rows <= 256)
                    visited.add((x, y, cols, rows))
                    return original_read(band, x, y, cols, rows)

                with patch.object(gdal.Band, 'ReadAsArray', bounded_read):
                    report = backend.compute(gdal, osr, np, {'index': index, 'bandMap': {role: 1, 'nir': 2}},
                                             raster, root, LIMITS)
                self.assertEqual(len(visited), 12)
                self.assertIn((768, 512, 5, 7), visited)
                self.assertEqual(report['counts'], dict(valid=width * height - 2, invalidInput=1,
                                                        nearZeroDenominator=1, outsideNominal=0))
                self.assertEqual(report['minimum'], expected)
                self.assertEqual(report['maximum'], expected)
                name = 'ndvi.tif' if index == 'ndvi' else 'ndwi.tif'
                with gdal.Open(str(root / name)) as ds:
                    band = ds.GetRasterBand(1)
                    self.assertEqual(band.GetBlockSize(), [256, 256])
                    self.assertEqual(band.ReadAsArray(width - 1, height - 1, 1, 1).item(), expected)
                    self.assertTrue(np.isnan(band.ReadAsArray(255, 256, 2, 1)).all())
