"""Exercise native selection, masks, safety limits and artifact readback in the sci image."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import sys
import zlib

if __package__:
    from .scientific_fixtures import DATA, generate
else:
    from scientific_fixtures import DATA, generate

import h5py
import numpy as np
import pyarrow.parquet as pq
from pyproj import CRS, Transformer

ROOT = Path(__file__).resolve().parents[4]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


load('runtime', ROOT / 'packages/gis/raster-runtime/runtime.py')
worker = load('scientific_decode', ROOT / 'lib/codecs/scientific/scientific-decode.py')
import scientific_grid as grid
from scientific_source import Variable

DecodeFailure = worker.DecodeFailure


class SpatialUnitTests(unittest.TestCase):
    def axis(self, units, epsg, samples=(500, 501, 502)):
        values = np.asarray(samples)
        coord = Variable('x', values.shape, ('x',), values.dtype, {'units': units}, values.__getitem__)
        return worker.regular_axis(coord, len(values), 1024, 'X', CRS.from_epsg(epsg))

    def test_projected_centers_in_crs_units(self):
        x, dx, reverse = self.axis('km', 32650)
        self.assertEqual((x - dx / 2, dx, reverse), (499500.0, 1000.0, False))
        for unit, step in [('kilometers', 1000), ('metres', 1), ('cm', .01), ('mm', .001),
                           ('ft', .3048), ('us_survey_ft', 1200 / 3937)]:
            with self.subTest(unit=unit):
                self.assertAlmostEqual(self.axis(unit, 32650)[1], step)
        self.assertAlmostEqual(self.axis('m', 2263)[1], 3937 / 1200)

    def test_angular_centers_and_incompatible_units(self):
        self.assertAlmostEqual(self.axis('rad', 4326, np.deg2rad([10, 11, 12]))[1], 1)
        self.assertEqual(self.axis('degrees_east', 4326)[1], 1)
        for units, epsg in [('degrees_east', 32650), ('m', 4326), ('unknown', 32650)]:
            with self.subTest(units=units):
                with self.assertRaises(DecodeFailure) as failure:
                    self.axis(units, epsg)
                self.assertEqual(failure.exception.code, 'UNSUPPORTED_SCIENTIFIC_LAYOUT')


class ScientificDecodeTests(unittest.TestCase):
    def setUp(self):
        private = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(private)
        generate(self.root, 'other')
        self.output = self.root / 'out'
        self.output.mkdir()

    def decode(self, name, tag, **selectors):
        return worker.decode({
            'path': str(self.root / name), 'format': tag, 'input_path': name,
            'selectors': {'max_chunks': 4096, 'max_decompressed_bytes': 64 * 2**20, **selectors},
        }, self.output)

    def rejection(self, name, tag, code, field=None, **selectors):
        with self.assertRaises(DecodeFailure) as error:
            self.decode(name, tag, **selectors)
        self.assertEqual(error.exception.code, code)
        if field:
            self.assertEqual(error.exception.fields, [field])
        self.assertEqual(list(self.output.iterdir()), [])
        return error.exception.details

    def test_netcdf_projected_kilometers(self):
        subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('scientific_fixtures.py')),
                        str(self.root), 'netcdf'], check=True)
        result = self.decode('projected.nc', 'netcdf')
        expected = (499500.0, 1000.0, 0, 4101500.0, 0, -1000.0)
        self.assertEqual(result['geotransform'], expected)
        with grid.read_grid(self.output / 'decoded') as tif:
            _, transform, crs, _ = grid.metadata(tif)
            self.assertEqual(crs.to_epsg(), 32650)
            self.assertEqual(transform.to_gdal(), expected)
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 3, 2), [[4, 5, 6], [1, 2, 3]])

    def test_netcdf_cf_selection_and_bitmask(self):
        subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('scientific_fixtures.py')),
                        str(self.root), 'netcdf'], check=True)
        details = self.rejection('weather.nc4', 'netcdf', 'AMBIGUOUS_FORMAT_REQUEST', 'variable')
        self.assertEqual([item['name'] for item in details['variables']], ['weather/temperature', 'weather/wind'])
        args = {'variable': 'weather/temperature'}
        times = self.rejection('weather.nc4', 'netcdf', 'AMBIGUOUS_FORMAT_REQUEST', 'time_slice', **args)
        self.assertEqual(times['coords'][1], {'index': 1, 'value': '2001-02-30T00:00:00'})
        self.rejection('weather.nc4', 'netcdf', 'AMBIGUOUS_FORMAT_REQUEST', 'level', **args, time_slice=1)
        value = self.decode('weather.nc4', 'netcdf', **args, level=1000,
                            time_slice={'start': '2001-02-30', 'end': '2001-03-01T01:00:00+01:00'},
                            qa_mask={'variable': 'quality', 'bit_range': [1, 2], 'keep_values': [1, 2], 'reject_bits': 8})
        self.assertEqual(value['shape'], [2, 2, 4])
        self.assertEqual(value['source_metadata']['level'], {'index': 1, 'value': 1000})
        self.assertEqual(value['bounds'], (19.5, 9.5, 23.5, 11.5))
        with grid.read_grid(self.output / 'decoded') as tif:
            _, _, crs, bands = grid.metadata(tif)
            self.assertEqual(bands, [(np.dtype('int16'), (256, 256), -9999)] * 2)
            self.assertEqual(crs.to_epsg(), 4326)
            nodata = -9999
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 4, 2),
                                          [DATA[1, 1, 1], [nodata, nodata, DATA[1, 1, 0, 2], nodata]])
            np.testing.assert_array_equal(grid.read_band(tif, 2, 0, 1, 4, 1)[0],
                                          [nodata, DATA[2, 1, 0, 1], DATA[2, 1, 0, 2], nodata])

    def test_hdf5_incompatible_units_leave_no_output(self):
        with h5py.File(self.root / 'mixed.h5', 'w') as file:
            data = file.create_dataset('temperature', data=DATA[0, 0])
            data.attrs['dimensions'] = ['y', 'x']
            data.attrs['crs'] = 'EPSG:32650'
            for axis, units, size in [('x', 'm', 4), ('y', 'degrees_north', 2)]:
                coord = file.create_dataset(axis, data=np.arange(size))
                coord.attrs['dimensions'] = [axis]
                coord.attrs['units'] = units
        reason = self.rejection('mixed.h5', 'hdf5', 'UNSUPPORTED_SCIENTIFIC_LAYOUT')
        self.assertIn('Y coordinate units', reason['reason'])

    def test_hdf5_alignment_and_ambiguous_level(self):
        self.rejection('weather.h5', 'hdf5', 'AMBIGUOUS_FORMAT_REQUEST', 'level')
        result = self.decode('weather.h5', 'hdf5', level={'index': 0}, crs='EPSG:3857',
                             target_grid={'bounds': [1000, 5960, 1080, 6000], 'width': 8, 'height': 4})
        self.assertEqual(result['source_metadata']['level']['value'], 850)
        self.assertEqual(result['geotransform'], (1000, 10, 0, 6000, 0, -10))
        with grid.read_grid(self.output / 'decoded') as tif:
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 8, 4),
                                          np.repeat(np.repeat(DATA[0, 0], 2, axis=0), 2, axis=1))
        (self.output / 'decoded').unlink()
        transform = Transformer.from_crs(3857, 4326, always_xy=True)
        bounds = [*transform.transform(1000, 5960), *transform.transform(1080, 6000)]
        projected = self.decode('weather.h5', 'hdf5', level=850, crs='EPSG:4326',
                                target_grid={'bounds': bounds, 'width': 4, 'height': 2})
        self.assertEqual(projected['crs'], 'EPSG:4326')
        self.assertEqual(projected['source_metadata']['source_crs'], 'EPSG:3857')
        with grid.read_grid(self.output / 'decoded') as tif:
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 4, 2), DATA[0, 0])

    def test_hdf5_external_link_is_refused(self):
        with h5py.File(self.root / 'linked.h5', 'w') as file:
            file['linked'] = h5py.ExternalLink('weather.h5', '/temperature')
        self.rejection('linked.h5', 'hdf5', 'UNSUPPORTED_SCIENTIFIC_LAYOUT')

    def test_point_geoparquet_preserves_crs_and_null(self):
        value = self.decode('points.hdf5', 'hdf5')
        self.assertEqual((value['artifact_kind'], value['shape'], value['bounds']), ('geoparquet', [3], [20., 10., 22., 12.]))
        table = pq.read_table(self.output / 'decoded')
        self.assertEqual(table['value'].to_pylist(), [5., None, 9.])
        geo = json.loads(table.schema.metadata[b'geo'])
        self.assertEqual(geo['columns']['geometry']['crs']['id']['code'], 4326)
        self.assertEqual(len(table['geometry'][0].as_py()), 21)

    def test_scalar_and_large_table_parquet(self):
        with h5py.File(self.root / 'table.h5', 'w') as file:
            file.create_dataset('quantity', data=np.arange(65_540))
        result = self.decode('table.h5', 'hdf5')
        self.assertEqual((result['artifact_kind'], result['shape']), ('parquet', [65_540]))
        self.assertEqual(pq.read_table(self.output / 'decoded')['value'][-1].as_py(), 65_539)
        (self.output / 'decoded').unlink()
        with h5py.File(self.root / 'scalar.h5', 'w') as file:
            file.create_dataset('quantity', data=250)
        self.decode('scalar.h5', 'hdf5')
        self.assertEqual(pq.read_table(self.output / 'decoded')['value'].to_pylist(), [250])

    def test_zarr_v2_v3_qa_band_and_readback(self):
        for name in ('weather.zarr', 'v2.zarr'):
            with self.subTest(name=name):
                result = self.decode(name, 'zarr', qa_mask={'variable': 'flags', 'band': 1, 'bit_mask': 7,
                                     'keep_values': [2, 4], 'reject_bits': 8, 'nodata': 1, 'valid_range': [0, 4]})
                self.assertEqual(result['shape'], [1, 2, 4])
                path = self.output / 'decoded'
                with grid.read_grid(path) as tif:
                    np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 4, 2),
                                                  [[4, -9999, 6, 7], [-9999, 1, 2, -9999]])
                path.unlink()

    def test_zarr_limits_and_symlinks(self):
        self.rejection('weather.zarr', 'zarr', 'SCIENTIFIC_LIMIT_EXCEEDED', max_chunks=1)
        self.rejection('weather.zarr', 'zarr', 'SCIENTIFIC_LIMIT_EXCEEDED', max_decompressed_bytes=10)
        self.rejection('ratio.zarr', 'zarr', 'SCIENTIFIC_LIMIT_EXCEEDED')
        metadata = self.root / 'v2.zarr' / 'temperature' / '.zarray'
        info = json.loads(metadata.read_text())
        metadata.write_text(json.dumps({**info, 'chunks': [10_000, 10_000]}))
        self.rejection('v2.zarr', 'zarr', 'SCIENTIFIC_LIMIT_EXCEEDED')
        metadata.write_text(json.dumps({**info, 'dimension_separator': '../'}))
        self.rejection('v2.zarr', 'zarr', 'INVALID_SCIENTIFIC_DATASET')
        (self.root / 'weather.zarr' / 'link').symlink_to('/etc/passwd')
        self.rejection('weather.zarr', 'zarr', 'INVALID_SCIENTIFIC_DATASET')

    def test_zarr_actual_decompression_is_bounded(self):
        path = self.root / 'v2.zarr' / 'temperature'
        info = json.loads((path / '.zarray').read_text())
        (path / '.zarray').write_text(json.dumps({**info, 'compressor': {'id': 'zlib', 'level': 1}}))
        (path / '0.0').write_bytes(zlib.compress(bytes(4096)))
        self.rejection('v2.zarr', 'zarr', 'SCIENTIFIC_LIMIT_EXCEEDED')


if __name__ == '__main__':
    unittest.main()
