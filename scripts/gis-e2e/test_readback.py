"""Exercise independent GIS readings against local fixtures."""

from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import DEFAULT, patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import readback


def local_gdal(test, driver):
    try:
        return readback.gdal_driver(driver)
    except RuntimeError as error:
        test.skipTest(str(error))


def pdal_launch_check(test, allowed):
    """Inspect the environment while the temporary directory still exists."""
    host_home = Path.home().resolve()

    def check(command, *, env, **kwargs):
        home = Path(env['HOME'])
        test.assertNotEqual(home.resolve(), host_home)
        test.assertEqual(list(home.iterdir()), [])
        test.assertEqual(env, {**allowed, 'HOME': str(home)})
        return DEFAULT

    return check


def make_laz(path, rows, epsg):
    csv_path = path.with_suffix('.csv')
    csv_path.write_text('X,Y,Z,Classification\n' + ''.join(','.join(map(str, row)) + '\n' for row in rows))
    pipeline = [
        {'type': 'readers.text', 'filename': str(csv_path), 'override_srs': f'EPSG:{epsg}'},
        {'type': 'writers.las', 'filename': str(path), 'compression': True, 'scale_x': 0.01, 'scale_y': 0.01},
    ]
    with readback.pdal_env() as env:
        subprocess.run(['pdal', 'pipeline', '--stdin', '--stream'], input=json.dumps(pipeline), text=True,
                       capture_output=True, check=True, timeout=30, env=env)


class ReadbackTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)

    def test_reads_top_level_window_arrays_with_the_existing_budget(self):
        path = self.path / 'windows.json'
        records = [{'id': 'holdout', 'row': 4, 'col': 8}]
        path.write_text(json.dumps(records))
        observed = json.loads(readback.encode_reply(readback.inspect(path)))
        self.assertEqual(observed, {'count': 1, 'records': records})
        path.write_text(json.dumps(['a' * readback.OUTPUT_BYTES]))
        with self.assertRaisesRegex(ValueError, '1 MiB'):
            readback.inspect(path)

    def test_raster_reads_multiple_windows_with_nodata(self):
        gdal = local_gdal(self, 'GTiff')
        from osgeo import osr
        path = self.path / 'dem.tif'
        ds = gdal.GetDriverByName('GTiff').Create(str(path), 1025, 513, 1, gdal.GDT_Float32, ['TILED=YES'])
        ds.SetGeoTransform((300000, 30, 0, 4500000, 0, -30))
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(32618)
        ds.SetSpatialRef(crs)
        ds.SetMetadataItem('VERTICAL_DATUM', 'EGM2008')
        band = ds.GetRasterBand(1)
        band.SetNoDataValue(-9999)
        band.Fill(2.5)
        band.WriteArray(readback.numpy().array([[8, -9999]]), 500, 500)
        band = ds = None
        original = gdal.Band.ReadAsArray
        calls = []

        def guarded(band, x, y, width, height):
            self.assertLessEqual(max(width, height), readback.WINDOW)
            calls.append((x, y))
            return original(band, x, y, width, height)

        with patch.object(gdal.Band, 'ReadAsArray', guarded):
            result = readback.inspect(path)
        self.assertEqual(len(calls), 12)
        valid = 1025 * 513 - 1
        self.assertEqual(result['stats'][0], dict(valid=valid, minimum=2.5, maximum=8,
                                                 mean=(2.5 * (valid - 1) + 8) / valid, values=None, nodata=-9999))
        self.assertEqual(result['bounds'], [300000, 4484610, 330750, 4500000])
        self.assertEqual(result['epsg'], 32618)
        self.assertEqual(result['verticalDatum'], 'EGM2008')
        self.assertNotIn('classes', result)

    def test_geopdf_requires_georeferencing_and_reads_page_pixels(self):
        gdal = local_gdal(self, 'PDF')
        from osgeo import osr
        import numpy as np
        raster = gdal.GetDriverByName('MEM').Create('', 32, 24, 3)
        raster.SetGeoTransform((582180, 30, 0, 4574220, 0, -30))
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(32618)
        raster.SetSpatialRef(crs)
        ramp = np.tile(np.arange(32, dtype=np.uint8) * 8, (24, 1))
        for i in range(1, 4):
            raster.GetRasterBand(i).WriteArray(ramp)
        path = self.path / 'atlas.geo.pdf'
        with gdal.GetDriverByName('PDF').CreateCopy(str(path), raster, options=['DPI=72']):
            pass
        observed = readback.inspect(path)
        self.assertEqual((observed['format'], observed['epsg']), ('PDF', 32618))
        self.assertTrue(observed['nonempty'])
        for measured, expected in zip(observed['transform'], raster.GetGeoTransform(), strict=True):
            self.assertAlmostEqual(measured, expected, places=5)
        raster.SetSpatialRef(None)
        plain = self.path / 'plain.geo.pdf'
        with gdal.GetDriverByName('PDF').CreateCopy(str(plain), raster, options=['GEO_ENCODING=NONE']):
            pass
        with self.assertRaisesRegex(ValueError, 'no usable georeferencing'):
            readback.inspect(plain)

    def test_invalid_geometry_reports_sample_fid(self):
        gdal = local_gdal(self, 'GPKG')
        from osgeo import ogr
        path = self.path / 'invalid.gpkg'
        with gdal.GetDriverByName('GPKG').Create(str(path), 0, 0, 0) as data:
            layer = data.CreateLayer('features', geom_type=ogr.wkbPolygon)
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetFID(7)
            feature.SetGeometry(ogr.CreateGeometryFromWkt('POLYGON ((0 0, 1 1, 0 1, 1 0, 0 0))'))
            layer.CreateFeature(feature)
        with self.assertRaisesRegex(readback.InvalidSample, 'FID 7') as refused:
            readback.inspect(path)
        self.assertEqual(refused.exception.code, 'READBACK_INVALID_GEOMETRY')

    def make_vector(self, driver, filename, count):
        gdal = local_gdal(self, driver)
        from osgeo import ogr, osr
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(4326)
        path = self.path / filename
        ds = gdal.GetDriverByName(driver).Create(str(path), 0, 0, 0, gdal.GDT_Unknown)
        options = ['ENCODING=UTF-8'] if driver == 'ESRI Shapefile' else []
        layer = ds.CreateLayer('features', crs, ogr.wkbLineString, options=options)
        layer.CreateField(ogr.FieldDefn('label', ogr.OFTString))
        for index in range(count):
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField('label', '观测点')
            geom = ogr.Geometry(ogr.wkbLineString)
            for j in range(1800 if index == 0 else 2):
                geom.AddPoint_2D(-74 + j / 2000, 40 + index / 1000)
            feature.SetGeometry(geom)
            layer.CreateFeature(feature)
        ds = None
        return path

    def test_vector_samples_have_bounded_wkt_and_row_counts(self):
        for driver, filename in [('GPKG', 'areas.gpkg'), ('GeoJSON', 'areas.geojson'), ('ESRI Shapefile', 'areas.shp')]:
            with self.subTest(driver=driver):
                path = self.make_vector(driver, filename, 160)
                result = readback.inspect(path)
                self.assertEqual(result['features'], 160)
                self.assertLessEqual(len(result['rows']), readback.SAMPLE_ROWS)
                self.assertTrue(result['rowsTruncated'])
                self.assertIsNone(result['area'])
                first = result['rows'][0]
                self.assertTrue(first['geometryTruncated'])
                self.assertEqual(len(first['geometry']), readback.WKT)
                self.assertTrue(first['geometry'].endswith('…'))
                self.assertEqual(result['epsg'], 4326)
                self.assertEqual(first['attributes']['label'], '观测点')

    def test_geoparquet_metadata_and_missing_driver(self):
        path = self.make_vector('Parquet', 'features.parquet', 200)
        result = readback.inspect(path)
        self.assertEqual(result['format'], 'GeoParquet')
        self.assertEqual(result['features'], 200)
        self.assertEqual(result['epsg'], 4326)
        self.assertEqual(result['geometryColumn'], 'geometry')
        self.assertEqual(result['schema'][0], {'name': 'label', 'type': 'String'})
        self.assertTrue(result['rowsTruncated'])
        self.assertAlmostEqual(result['bounds'][0], -74)
        self.assertAlmostEqual(result['bounds'][-1], 40.199)
        with patch('osgeo.gdal.GetDriverByName', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'Missing dependency: GDAL Parquet driver'):
                readback.inspect(path)

    def test_zip_streams_payload_and_validates_manifest(self):
        path = self.path / 'bundle.zip'
        payload = b'A' * (readback.IO_BYTES * 5 + 17)
        expected_digest = sha256(payload).hexdigest()
        data = {'data/first': payload, 'map/second': b'B'}
        report = json.dumps({'artifacts': [{'sha256': sha256(item).hexdigest()} for item in data.values()]}).encode()
        data['report.json'] = report
        entries = [dict(packagePath=name, sha256=sha256(item).hexdigest(), sizeBytes=len(item))
                   for name, item in data.items()]
        with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            for name, item in data.items():
                archive.writestr(name, item)
            archive.writestr('MANIFEST_SHA256.json', json.dumps(dict(version='bundle-mixed-v1', entries=entries)))
        with patch.object(zipfile.ZipFile, 'read', side_effect=AssertionError('unbounded archive read')):
            result = readback.inspect(path)
        self.assertEqual(result['digest'], expected_digest)
        self.assertEqual(result['bytes'], len(payload))
        self.assertEqual(result['members'], [*data, 'MANIFEST_SHA256.json'])
        self.assertEqual(result['digests'], [entry['sha256'] for entry in entries])
        with patch.object(readback, 'ZIP_HASH_BYTES', len(payload) - 1):
            with self.assertRaisesRegex(ValueError, 'verification budget'):
                readback.inspect(path)
        entries[0]['sizeBytes'] += 1
        with zipfile.ZipFile(path, 'w') as archive:
            for name, item in data.items():
                archive.writestr(name, item)
            archive.writestr('MANIFEST_SHA256.json', json.dumps(dict(version='bundle-mixed-v1', entries=entries)))
        with self.assertRaisesRegex(ValueError, 'Member mismatch'):
            readback.inspect(path)

    def test_netcdf_variable_dimension_attribute_and_legacy_small_cube(self):
        gdal = local_gdal(self, 'netCDF')
        path = self.path / 'sample.nc'
        ds = gdal.GetDriverByName('netCDF').CreateMultiDimensional(str(path))
        root = ds.GetRootGroup()
        t = root.CreateDimension('time', 'TEMPORAL', '', 2)
        x = root.CreateDimension('x', 'HORIZONTAL_X', 'EAST', 3)
        ext = gdal.ExtendedDataType.Create(gdal.GDT_Float64)
        root.CreateAttribute('title', [], gdal.ExtendedDataType.CreateString()).Write('Test climate cube')
        for name in ('value', 'n_total', 'n_valid', 'n_excluded_qa', 'n_nodata'):
            arr = root.CreateMDArray(name, [t, x], ext)
            arr.WriteArray(readback.numpy().array([[1, 2, 3], [4, 5, 6]], dtype=float))
        arr = root = ds = None
        result = readback.inspect(path)
        self.assertEqual(result['bins'], 2)
        self.assertEqual(result['valid'], 6)
        self.assertEqual(result['values'][1], [4, 5, 6])
        self.assertEqual(result['support'][4], [4, 5, 6])
        self.assertEqual(result['attributes']['title'], 'Test climate cube')
        self.assertIn({'name': '/x', 'size': 3}, result['dimensions'])
        self.assertIn('/value', {variable['name'] for variable in result['variables']})

    def test_large_netcdf_uses_metadata_without_reading_values(self):
        gdal = local_gdal(self, 'netCDF')
        from osgeo import osr
        path = self.path / 'large.nc'
        ds = gdal.GetDriverByName('netCDF').CreateMultiDimensional(str(path))
        root = ds.GetRootGroup()
        y = root.CreateDimension('lat', 'HORIZONTAL_Y', 'NORTH', 2048)
        x = root.CreateDimension('lon', 'HORIZONTAL_X', 'EAST', 4096)
        ext = gdal.ExtendedDataType.Create(gdal.GDT_Float32)
        for dim in (y, x):
            coordinate = root.CreateMDArray(dim.GetName(), [dim], ext)
            coordinate.WriteArray(readback.numpy().arange(dim.GetSize(), dtype='float32'))
        height = root.CreateMDArray('elevation', [y, x], ext)
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(4326)
        height.SetSpatialRef(crs)
        height.WriteArray(readback.numpy().array([[100]], dtype='float32'), array_start_idx=[0, 0])
        ds.FlushCache()
        coordinate = height = root = ds = None
        with patch.object(gdal.MDArray, 'ReadAsArray', side_effect=AssertionError('unexpected data read')):
            result = readback.inspect(path)
        elevation = next(v for v in result['variables'] if v['name'] == '/elevation')
        self.assertEqual(elevation['epsg'], 4326)
        self.assertEqual(elevation['dimensions'], ['lat', 'lon'])

    def test_pdal_readback_excludes_private_environment_and_absent_paths(self):
        allowed = {'PATH': 'bin', 'LANG': 'C'}
        env = dict(allowed, HOME=str(Path.home()), GIS_LAUNCHER_ENV_FILE='private.env', DEEPSEEK_API_KEY='private',
                   ACCESS_TOKEN='private', HTTP_PROXY='private', OTHER_LOCATION='private.env')
        with patch.dict(os.environ, env, clear=True), patch.object(shutil, 'which', return_value='pdal'), \
                patch.object(subprocess, 'Popen', side_effect=pdal_launch_check(self, allowed)) as spawn:
            child = spawn.return_value.__enter__.return_value
            child.stdout.read.return_value = b'{}'
            child.wait.return_value = 0
            self.assertEqual(readback.pdal_json('info', '--summary', 'points.laz'), {})
        spawn.assert_called_once()
        self.assertFalse(Path(spawn.call_args.kwargs['env']['HOME']).exists())

    @unittest.skipUnless(shutil.which('pdal'), 'PDAL CLI is unavailable')
    def test_laz_point_count_bounds_crs_and_classification_sample(self):
        path = self.path / 'points.laz'
        make_laz(path, [(500000 + i, 4540000, 100, 2 if i < 125 else 5) for i in range(140)], 32618)
        result = readback.inspect(path)
        self.assertEqual(result['points'], 140)
        self.assertEqual(result['bounds']['maxx'], 500139)
        self.assertIn('UTM zone 18N', result['horizontalCrs'])
        self.assertEqual(result['sampledPoints'], 128)
        self.assertEqual(result['classificationSample'], {'2': 125, '5': 3})
        with patch.object(readback.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'Missing dependency: PDAL'):
                readback.inspect(path)

    def test_reply_cap_counts_utf8_and_newline(self):
        self.assertEqual(len(readback.encode_reply({'x': 'a' * (readback.OUTPUT_BYTES - 9)})), readback.OUTPUT_BYTES)
        with self.assertRaisesRegex(ValueError, 'exceeds 1 MiB'):
            readback.encode_reply({'x': '城' * (readback.OUTPUT_BYTES // 3)})

    def test_csv_retains_all_waveform_rows_within_budget(self):
        path = self.path / 'waveform.csv'
        path.write_text('bin,power\n' + ''.join(f'{index},1\n' for index in range(755)))
        result = readback.inspect(path)
        self.assertEqual(len(result['rows']), 755)
        self.assertEqual(result['rows'][-1], {'bin': '754', 'power': '1'})


if __name__ == '__main__':
    unittest.main()
