"""Read a real GeoTIFF mosaic and verify compositing, CRS and coverage."""
import importlib.util
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from osgeo import gdal, osr


spec = importlib.util.spec_from_file_location('ortho_worker', Path(__file__).resolve().parents[1] / 'src/backend.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
gdal.UseExceptions()
osr.UseExceptions()


class MosaicTests(unittest.TestCase):
    def test_real_mosaic_last_valid_source_and_crs_refusal(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'images').mkdir()
            output = root / 'mosaic.tif'
            grid = dict(epsg=32650, origin=[500000, 4000000], pixelSize=1, width=4, height=2)
            (root / 'request.json').write_text(json.dumps(dict(grid=grid, count=2)))

            def tile(index, offset, value, epsg):
                srs = osr.SpatialReference()
                srs.ImportFromEPSG(epsg)
                with gdal.GetDriverByName('GTiff').Create(str(root / 'images' / f'tile-{index}.tif'), 2, 2, 3,
                                                         gdal.GDT_Byte, options=['PHOTOMETRIC=RGB']) as file:
                    file.SetSpatialRef(srs)
                    file.SetGeoTransform((grid['origin'][0] + offset, 1, 0, grid['origin'][1], 0, -1))
                    for band in range(1, 4):
                        file.GetRasterBand(band).Fill(value)

            tile(1, 0, 10, 32650)
            tile(2, 1, 20, 32650)
            with patch.multiple(worker, INPUT=root, OUTPUT=output):
                result = worker.mosaic(gdal, osr, np)
                self.assertEqual((result['valid_pixels'], result['uncovered_pixels'], result['overlap_pixels']), (6, 2, 2))
                self.assertEqual([row['winner_pixels'] for row in result['tiles']], [2, 4])
                self.assertEqual(result['raster_sha256'], sha256(output.read_bytes()).hexdigest())
                with gdal.Open(str(output)) as checked:
                    np.testing.assert_array_equal(checked.ReadAsArray()[0], [[10, 20, 20, 0], [10, 20, 20, 0]])
                output.unlink()
                tile(2, 1, 20, 32651)
                with self.assertRaisesRegex(worker.Refusal, 'CRS_MISMATCH'):
                    worker.mosaic(gdal, osr, np)
                self.assertFalse(output.exists())
