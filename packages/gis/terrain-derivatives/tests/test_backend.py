"""Run against the built package or the local source tree."""
import hashlib
import os
from pathlib import Path
import tempfile
import sys
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'src'))
import backend as worker
from files import Refusal


class TerrainTests(unittest.TestCase):
    def test_truncated_dem_header_and_pixel_data_report_input_recovery(self):
        from osgeo import gdal, osr

        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            source = root_dir / 'dem.tif'
            srs = osr.SpatialReference()
            srs.ImportFromEPSG(32618)
            gdal.UseExceptions()
            with gdal.GetDriverByName('GTiff').Create(str(source), 64, 64, 1, gdal.GDT_Int16) as data:
                data.SetGeoTransform((300000, 10, 0, 4500000, 0, -10))
                data.SetSpatialRef(srs)
                data.GetRasterBand(1).Fill(42)
            original = source.read_bytes()
            self.assertTrue(original)
            scratch = root_dir / 'stage'
            scratch.mkdir()
            request = {
                'tool': worker.TOOL, 'root': str(root_dir), 'trustedRoots': [str(root_dir)],
                'context': {'sessionId': 'session', 'callId': 'bad-dem'},
                'args': {'dem': 'dem.tif', 'output': 'slope.tif', 'operation': 'slope', 'vertical_unit_to_metre': 1},
                'limits': {'maxCells': 4096, 'maxFileBytes': 1 << 20, 'maxOutputBytes': 1 << 20},
            }
            for length in [4, len(original) // 2]:
                with self.subTest(length=length):
                    (scratch / 'dem.tif').unlink(missing_ok=True)
                    (scratch / 'normalized.tif').unlink(missing_ok=True)
                    source.write_bytes(original[:length])
                    with self.assertRaisesRegex(Refusal, 'truncation or corruption') as error:
                        worker.execute(request, scratch, gdal.VersionInfo('RELEASE_NAME'))
                    self.assertEqual(error.exception.code, 'INVALID_DEM')
                    self.assertFalse((root_dir / 'slope.tif').exists())
    def test_partial_tiles(self):
        tiles = list(worker.windows(513, 257))
        self.assertEqual(sum(w*h for x, y, w, h in tiles), 513*257)
        self.assertEqual(tiles[-1], (512, 256, 1, 1))

    def test_traversal(self):
        with self.assertRaises(Refusal):
            worker.tiff_path('../bad.tif')

    def test_grid_budget(self):
        from osgeo import gdal
        gdal.UseExceptions()
        data = gdal.GetDriverByName('MEM').Create('', 513, 512, 1)
        with self.assertRaisesRegex(Refusal, 'maxCells'):
            worker.projected_grid(data, 262144)

    def test_real_horn_angles_and_mask_round_trip(self):
        import numpy as np
        from osgeo import gdal, osr
        gdal.UseExceptions()
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(32632)
        with tempfile.TemporaryDirectory() as directory:
            root_dir = Path(directory)
            workspace = root_dir / 'workspace'
            workspace.mkdir()
            source = workspace / 'dem.tif'
            with gdal.GetDriverByName('GTiff').Create(str(source), 258, 5, 1, gdal.GDT_Float64) as dataset:
                dataset.SetGeoTransform((500000, 1, 0, 4500000, 0, -1))
                dataset.SetSpatialRef(srs)
                dataset.SetMetadataItem('VERTICAL_DATUM', 'test grid')
                band = dataset.GetRasterBand(1)
                band.SetUnitType('m')
                band.SetNoDataValue(-9999)
                grid = np.tile(np.arange(258, dtype=float), (5, 1))
                grid[1, 1] = -9999
                band.WriteArray(grid)

            for operation, degrees in [('slope', 45), ('aspect', 270)]:
                with self.subTest(operation=operation):
                    scratch = root_dir / operation
                    scratch.mkdir()
                    # Publication checks that the sandbox job marker is present.
                    marker = scratch / 'job.json'
                    marker.touch()
                    cwd = Path.cwd()
                    try:
                        os.chdir(scratch)
                        receipt = worker.execute({
                            'tool': worker.TOOL, 'root': str(workspace), 'trustedRoots': [str(workspace)],
                            'context': {'sessionId': 'session', 'callId': operation},
                            'args': {'dem': source.name, 'output': f'{operation}.tif', 'operation': operation,
                                     'vertical_unit_to_metre': 1, 'horizontal_crs': 'EPSG:32632',
                                     'vertical_datum': 'test grid'},
                            'limits': {'maxCells': 258 * 5, 'maxFileBytes': 1 << 20, 'maxOutputBytes': 1 << 20},
                        }, scratch, gdal.VersionInfo('RELEASE_NAME'))
                    finally:
                        os.chdir(cwd)
                    output = workspace / receipt['output']['path']
                    self.assertEqual(hashlib.sha256(output.read_bytes()).hexdigest(), receipt['output']['sha256'])
                    self.assertEqual(receipt['domain']['minimumDegrees'], degrees)
                    self.assertEqual(receipt['domain']['maximumDegrees'], degrees)
                    self.assertEqual(receipt['domain']['validCells'], 256 * 3 - 4)
                    with gdal.Open(str(output)) as dataset:
                        values = dataset.GetRasterBand(1).ReadAsArray()
                        self.assertEqual(values[1, 1], worker.NODATA)
                        self.assertEqual(values[2, 255], degrees)
                        self.assertEqual(values[2, 256], degrees)

    def test_float32_horn_neighborhoods_and_azimuth_wrap(self):
        import numpy as np
        from osgeo import gdal, osr
        gdal.UseExceptions()
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(32618)
        transform = (582180, 30, 0, 4574220, 0, -30)
        samples = [
            ('slope', [[358.66885, 355.78806, 352.38312], [355.6683, 353.16077, 349.73987],
                       [352.5716, 349.67932, 345.64578]], 8.400158),
            ('aspect', [[260.78503, 263.04834, 263.32837], [261.69135, 262.68188, 261.74069],
                        [265.25, 263.43451, 262.29437]], 4.265198),
            ('aspect', [[10, 10, 10], [20, 20, 20], [30, 30, 30]], 0),
        ]
        with tempfile.TemporaryDirectory() as directory:
            for i, (operation, values, degrees) in enumerate(samples):
                with self.subTest(operation=operation, degrees=degrees):
                    prepared = gdal.GetDriverByName('MEM').Create('', 3, 3, 1, gdal.GDT_Float32)
                    prepared.SetGeoTransform(transform)
                    prepared.SetSpatialRef(srs)
                    prepared.GetRasterBand(1).WriteArray(np.array(values, dtype=np.float32))
                    path = Path(directory) / f'{i}.tif'
                    worker.derive(path, prepared, operation)
                    result = worker.verify_output(path, 3, 3, transform, srs, prepared, operation)
                    self.assertEqual(result['validCells'], 1)
                    self.assertAlmostEqual(result['maximumDegrees'], degrees, places=5)
                    if degrees == 0:
                        with gdal.Open(str(path), gdal.GA_Update) as out:
                            out.GetRasterBand(1).WriteArray(np.array([[359.99997]], dtype=np.float32), 1, 1)
                        # Float32's predecessor of 360 is just beyond the threshold.
                        with self.assertRaisesRegex(Refusal, 'angles differ'):
                            worker.verify_output(path, 3, 3, transform, srs, prepared, operation)
                        with gdal.Open(str(path), gdal.GA_Update) as out:
                            out.GetRasterBand(1).WriteArray(np.array([[360]], dtype=np.float32), 1, 1)
                        worker.verify_output(path, 3, 3, transform, srs, prepared, operation)

    def test_refuses_in_range_but_wrong_angles(self):
        import numpy as np
        from osgeo import gdal, osr
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(32632)
        transform = (500000, 1, 0, 4500000, 0, -1)
        prepared = gdal.GetDriverByName('MEM').Create('', 3, 3, 1, gdal.GDT_Float64)
        prepared.GetRasterBand(1).WriteArray(np.tile(np.arange(3, dtype=float), (3, 1)))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'wrong.tif'
            with gdal.GetDriverByName('GTiff').Create(str(path), 3, 3, 1, gdal.GDT_Float32) as dataset:
                dataset.SetGeoTransform(transform)
                dataset.SetSpatialRef(srs)
                band = dataset.GetRasterBand(1)
                band.SetNoDataValue(worker.NODATA)
                band.SetUnitType('degree')
                band.Fill(worker.NODATA)
                band.WriteArray(np.array([[25]], dtype=np.float32), 1, 1)
            with self.assertRaisesRegex(Refusal, 'Horn control'):
                worker.verify_output(path, 3, 3, transform, srs, prepared, 'slope')



if __name__ == '__main__':
    unittest.main()
