"""Validate public-data tooling with temporary, offline GIS inputs."""

from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from http.client import BadStatusLine, IncompleteRead
import importlib.util
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_readback import local_gdal, make_laz, pdal_launch_check


SCRIPT = Path(__file__).with_name('prepare-public-data.py')
spec = importlib.util.spec_from_file_location('prepare_public_data', SCRIPT)
prep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prep)


class PreparationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)

    def raster(self, path, *, epsg=prep.METRIC, datum=prep.DATUM, xsize=30, ysize=-30, skew=0, fill=95):
        gdal = local_gdal(self, 'GTiff')
        west, south, east, north = prep.metric_grid(prep.TERRAIN, 30)
        ds = gdal.GetDriverByName('GTiff').Create(str(path), (east - west) // 30, (north - south) // 30,
                                                  1, gdal.GDT_Float32)
        ds.SetSpatialRef(prep.srs(epsg))
        ds.SetGeoTransform((west, xsize, skew, north, 0, ysize))
        if datum is not None:
            ds.SetMetadataItem('VERTICAL_DATUM', datum)
        band = ds.GetRasterBand(1)
        band.SetUnitType('m')
        band.SetNoDataValue(-9999)
        band.Fill(fill)

    def manifest(self, scenario, source='https://example.org/sample'):
        path = self.cache / scenario
        document = dict(version=1, scenario=scenario, sources=[source], files=prep.inventory(path, scenario))
        manifest = path / 'manifest.json'
        manifest.write_text(json.dumps(document), encoding='utf-8')
        return manifest

    def cli(self, scenario, *args):
        return subprocess.run([sys.executable, '-B', str(SCRIPT), '--cache-dir', str(self.cache),
                               '--scenario', scenario, *args], text=True, capture_output=True, timeout=30)

    def test_projection_north_up_square_pixels_and_vertical_datum(self):
        path = self.cache / 'dem.tif'
        self.raster(path)
        prep.validate_raster(path, 30, prep.DATUM)
        for mutation, error in [
            ({'epsg': 4326}, 'projection'), ({'epsg': 2263}, 'projection'),
            ({'skew': 1}, 'north-up'), ({'ysize': 30}, 'north-up'),
            ({'xsize': 20}, 'square pixels'), ({'xsize': 20, 'ysize': -20}, 'resolution'),
            ({'datum': None}, 'vertical datum'), ({'datum': 'EGM96'}, 'vertical datum'),
            ({'fill': -9999}, 'no valid cells'),
        ]:
            with self.subTest(mutation=mutation):
                self.raster(path, **mutation)
                with self.assertRaisesRegex(ValueError, error):
                    prep.validate_raster(path, 30, prep.DATUM)

    def test_validate_only_cli_checks_manifest_and_does_not_write(self):
        path = self.cache / 's2'
        path.mkdir()
        artifact = path / 'dem.tif'
        self.raster(artifact)
        manifest = self.manifest('s2', prep.DEM_URL)
        original = manifest.stat().st_mtime_ns
        with patch.object(prep, 'urlopen', side_effect=AssertionError('offline validation used network')):
            with redirect_stdout(StringIO()):
                self.assertEqual(prep.main(['--cache-dir', str(self.cache), '--scenario', 's2', '--validate-only']), 0)
        result = self.cli('s2', '--validate-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('VERIFIED s2:', result.stdout)
        self.assertEqual(manifest.stat().st_mtime_ns, original)
        with artifact.open('ab') as stream:
            stream.write(b'altered')
        result = self.cli('s2', '--validate-only')
        self.assertEqual(result.returncode, 1)
        self.assertIn('UNVERIFIED s2:', result.stderr)
        self.assertIn('SHA-256 or byte count mismatch', result.stderr)

    def test_cache_publication_reuses_verified_manifest_and_rejects_linked_artifact(self):
        def fixture(scenario, target, scratch):
            self.assertEqual(scenario, 's2')
            self.raster(target / 'dem.tif')
            return [prep.DEM_URL]

        with patch.object(prep, 'build', side_effect=fixture) as build:
            prep.prepare(self.cache, 's2')
            prep.prepare(self.cache, 's2')
        self.assertEqual(build.call_count, 1)
        self.assertEqual({item.name for item in self.cache.iterdir()}, {'s2'})
        artifact = self.cache / 's2' / 'dem.tif'
        moved = artifact.rename(self.cache / 'elsewhere.tif')
        artifact.symlink_to(moved)
        with self.assertRaisesRegex(ValueError, 'linked artifact'):
            prep.verify_cache(self.cache / 's2', 's2')

    def test_missing_cache_and_network_failure_are_unverified(self):
        result = self.cli('all', '--validate-only')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr.count('UNVERIFIED'), len(prep.OUTPUTS))
        self.assertEqual(list(self.cache.iterdir()), [])
        local_gdal(self, 'GTiff')
        errors = StringIO()
        with patch.object(prep.Sources, 'cog_path', side_effect=URLError('offline')), redirect_stderr(errors):
            self.assertEqual(prep.main(['--cache-dir', str(self.cache), '--scenario', 's2']), 1)
        self.assertIn('UNVERIFIED s2:', errors.getvalue())
        self.assertIn('offline', errors.getvalue())
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_interrupted_downloads_leave_no_partial_cache_and_all_continues(self):
        path = self.cache / 's2'
        path.mkdir()
        self.raster(path / 'dem.tif')
        self.manifest('s2')
        errors, output = StringIO(), StringIO()
        failures = [IncompleteRead(b'partial'), BadStatusLine('invalid header'), TimeoutError(),
                    OSError('reset'), URLError('offline')]

        def download(scenario, target, scratch):
            prep.Sources().fetch('https://example.org/sample', scratch / 'sample')

        with patch.object(prep, 'build', side_effect=download), patch.object(prep, 'urlopen', side_effect=failures), \
                redirect_stderr(errors), redirect_stdout(output):
            self.assertEqual(prep.main(['--cache-dir', str(self.cache), '--scenario', 'all']), 1)
        self.assertIn('UNVERIFIED s1: IncompleteRead', errors.getvalue())
        self.assertIn('VERIFIED s2:', output.getvalue())
        self.assertIn('UNVERIFIED s3: BadStatusLine', errors.getvalue())
        self.assertIn('UNVERIFIED s4: TimeoutError', errors.getvalue())
        self.assertIn('UNVERIFIED s5: reset', errors.getvalue())
        self.assertIn('UNVERIFIED s6:', errors.getvalue())
        self.assertEqual(list(self.cache.iterdir()), [path])

    def test_cache_reuse_and_validate_only_reject_a_hyphenated_layer_with_matching_digest(self):
        gdal = local_gdal(self, 'GPKG')
        from osgeo import ogr
        path = self.cache / 's1'
        path.mkdir()
        geom = ogr.Geometry(ogr.wkbMultiPolygon)
        geom.AddGeometry(prep.rectangle((-74.011, 40.711, -74.010, 40.712)))
        rows = [(geom, '1', 'fixture', '建筑')]
        prep.write_polygons(path / 'buildings.gpkg', rows, prep.METRIC)
        prep.write_polygons(path / 'buildings-wgs84.gpkg', rows, 4326)
        prep.write_polygons(path / 'geometry-cases.gpkg', prep.geometry_cases(rows), prep.METRIC)
        with gdal.OpenEx(str(path / 'buildings-wgs84.gpkg'), gdal.OF_VECTOR | gdal.OF_UPDATE) as ds:
            ds.GetLayer(0).Rename('buildings-wgs84')
        self.manifest('s1')
        result = self.cli('s1', '--validate-only')
        self.assertEqual(result.returncode, 1)
        self.assertIn('UNVERIFIED s1:', result.stderr)
        self.assertIn('incompatible layer name', result.stderr)
        with self.assertRaisesRegex(ValueError, 'incompatible layer name'):
            prep.prepare(self.cache, 's1')

    def test_clipped_urban_crs_labels_and_geometry_cases(self):
        local_gdal(self, 'GPKG')
        path = self.cache / 's1'
        path.mkdir()
        # The input polygon crosses the west edge of the AOI before clipping.
        raw = {'type': 'FeatureCollection', 'features': [{'type': 'Feature',
               'properties': {'bin': '123', 'base_bbl': '456'}, 'geometry': {'type': 'Polygon', 'coordinates': [[
                   [-74.015, 40.710], [-74.009, 40.710], [-74.009, 40.715], [-74.015, 40.715], [-74.015, 40.710],
               ]]}}]}

        def fixture(_, target, **kwargs):
            target.write_text(json.dumps(raw), encoding='utf-8')

        with patch.object(prep.Sources, 'fetch', side_effect=fixture):
            prep.build('s1', path, self.cache)
        self.manifest('s1')
        prep.verify_cache(path, 's1')
        geometries = prep.verify_polygons(path / 'buildings-wgs84.gpkg', 4326, prep.URBAN)
        self.assertAlmostEqual(geometries[0].GetEnvelope()[0], prep.URBAN[0])
        gdal = local_gdal(self, 'GPKG')
        for file, layer in [('buildings-wgs84.gpkg', 'buildings_wgs84'), ('geometry-cases.gpkg', 'geometry_cases')]:
            with gdal.OpenEx(str(path / file), gdal.OF_VECTOR, allowed_drivers=['GPKG']) as data:
                self.assertEqual(data.GetLayer(0).GetName(), layer)

    def test_science_cache_checks_gpcp_grid_and_geoparquet(self):
        gdal = local_gdal(self, 'netCDF')
        local_gdal(self, 'Parquet')
        import numpy as np
        path = self.cache / 's3'
        path.mkdir()
        ds = gdal.GetDriverByName('netCDF').CreateMultiDimensional(str(path / 'gpcp-2024.nc'))
        root = ds.GetRootGroup()
        ext = gdal.ExtendedDataType.Create(gdal.GDT_Float32)
        axes = []
        days = [(day - date(1800, 1, 1)).days for day in prep.GPCP_MONTHS]
        for name, values in [('time', days), ('lat', [36.25, 38.75, 41.25]),
                             ('lon', [281.25, 283.75, 286.25, 288.75])]:
            dim = root.CreateDimension(name, '', '', len(values))
            coord = root.CreateMDArray(name, [dim], ext)
            coord.WriteArray(np.array(values, dtype=np.float32))
            if name == 'time':
                coord.SetUnit('days since 1800-1-1 00:00:0.0')
            axes.append(dim)
        data = root.CreateMDArray('precip', axes, ext)
        data.SetUnit('mm/day')
        data.WriteArray(np.ones((12, 3, 4), dtype=np.float32))
        data = coord = root = ds = None
        from osgeo import ogr
        polygon = ogr.Geometry(ogr.wkbMultiPolygon)
        polygon.AddGeometry(prep.rectangle((-74.011, 40.711, -74.010, 40.712)))
        prep.write_polygons(path / 'buildings.parquet', [(polygon, '1', 'fixture', '建筑')], 4326, 'Parquet')
        self.manifest('s3', prep.GPCP_URL)
        prep.verify_cache(path, 's3')

    def test_local_warp_produces_valid_dem_and_aligned_cogs(self):
        gdal = local_gdal(self, 'COG')
        path = self.cache / 's4'
        path.mkdir()
        source = self.cache / 'source.tif'
        angular = 1 / 3600
        with gdal.GetDriverByName('GTiff').Create(str(source), 400, 400, 1, gdal.GDT_Float32) as ds:
            ds.SetSpatialRef(prep.srs(4326))
            ds.SetGeoTransform((-74.10, angular, 0, 41.36, 0, -angular))
            ds.GetRasterBand(1).Fill(95)
        with patch.object(prep.Sources, 'cog_path', return_value=str(source)):
            prep.clip_s4_dem(prep.Sources(), path / 'dem.tif')
            for epoch in prep.SENTINEL_SCENES:
                for band, resolution in prep.SENTINEL_BANDS.items():
                    prep.warp_cog(prep.Sources(), prep.DEM_URL, path / f'{epoch}-{band}.tif', resolution,
                                  cog=True, bounds=prep.S4_BOUNDS, resample='near')
        self.manifest('s4')
        prep.verify_cache(path, 's4')

    def test_pdal_pipeline_inherits_only_runtime_paths_and_locale(self):
        allowed = {key: key.lower() for key in ('PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'PROJ_DATA', 'PROJ_LIB', 'GDAL_DATA')}
        env = dict(allowed, HOME=str(Path.home()), GIS_LAUNCHER_ENV_FILE='private.env', API_KEY='private', TOKEN='private',
                   HTTPS_PROXY='private', OTHER_LOCATION='private.env')
        with patch.dict(os.environ, env, clear=True), patch.object(shutil, 'which', return_value='pdal'), \
                patch.object(prep, 'metric_grid', return_value=(0, 0, 1, 1)), \
                patch.object(subprocess, 'run', side_effect=pdal_launch_check(self, allowed)) as run:
            prep.clip_points('raw.laz', 'points.laz')
        run.assert_called_once()
        self.assertFalse(Path(run.call_args.kwargs['env']['HOME']).exists())

    @unittest.skipUnless(shutil.which('pdal'), 'PDAL CLI is unavailable')
    def test_point_clip_and_redundant_leveling_fixture(self):
        local_gdal(self, 'GTiff')
        path = self.cache / 's5'
        path.mkdir()
        west, south, _, _ = prep.metric_grid(prep.TERRAIN, 10)
        source = self.cache / 'raw.laz'
        make_laz(source, [(west - 50, south - 50, 100, 2), (west + 20, south + 20, 100, 5)], prep.METRIC)
        prep.clip_points(source, path / 'points.laz')
        self.assertEqual(prep.inspect(path / 'points.laz')['points'], 1)
        network = path / 'leveling.xml'
        prep.write_leveling(network)
        self.manifest('s5')
        prep.verify_cache(path, 's5')
        valid = network.read_text(encoding='utf-8')
        network.write_text(valid.replace(' tol-abs="10"', ''), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'absolute tolerance in millimetres'):
            prep.validate_leveling(network)
        network.write_text(valid.replace('stdev="1"', 'stdev="0"'), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'Invalid leveling observation'):
            prep.validate_leveling(network)

    def test_monitoring_stations_are_clipped_to_districts(self):
        local_gdal(self, 'GPKG')
        path = self.cache / 's6'
        path.mkdir()
        borough = {'type': 'FeatureCollection', 'features': [{'type': 'Feature',
                   'properties': {'boroname': 'Sample', 'borocode': '1'},
                   'geometry': {'type': 'Polygon', 'coordinates': [[
                       [-74.2, 40.7], [-74.0, 40.7], [-74.0, 40.8], [-74.2, 40.8], [-74.2, 40.7],
                   ]]}}]}
        stations = ''.join(f'{ident:<11} {lat:8.4f} {lon:9.4f} {height:6.1f}    {name:<30}\n'
                           for ident, lat, lon, height, name in [
                               ('US000000001', 40.75, -74.10, 50, 'Inside'),
                               ('US000000002', 40.75, -73.95, 30, 'Outside'),
                           ])

        def fixture(url, target, **kwargs):
            if target.suffix == '.geojson':
                self.assertIn('/resource/gthc-hcne.geojson?', url)
                self.assertIn('the_geom%2Cboroname%2Cborocode', url)
            target.write_text(stations if target.suffix == '.txt' else json.dumps(borough), encoding='utf-8')

        with patch.object(prep.Sources, 'fetch', side_effect=fixture):
            prep.build('s6', path, self.cache)
        self.manifest('s6', prep.GHCN_URL)
        prep.verify_cache(path, 's6')
        self.assertEqual((path / 'stations.csv').read_text(encoding='utf-8').splitlines()[1:],
                         ['US000000001,-74.1000,40.7500,50.0,Inside'])


if __name__ == '__main__':
    unittest.main()
