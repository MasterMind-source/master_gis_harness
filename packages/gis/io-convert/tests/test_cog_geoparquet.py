"""Offline native decoders preserve selected samples, tiles, geometry and attributes."""
import json
from pathlib import Path
import unittest

import test_scientific_decode as base
from cog_geoparquet_fixtures import generate

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pyogrio
import shapely
import scientific_cog as cog
from pyproj import Transformer
import scientific_grid as grid


class CogMaskTests(unittest.TestCase):
    def test_qa_override_preserves_independent_mask(self):
        create_mask = grid.bind('GDALCreateMaskBand', grid.I, grid.P, grid.I)
        with grid.create_grid(b'', b'MEM', 3, 1, 1, np.dtype('uint8'), grid.Affine.identity(),
                              grid.CRS.from_epsg(32650), 0) as src:
            qa = grid.get_band(src, 1)
            self.assertEqual(create_mask(qa, 0), 0)
            mask = np.array([[255, 0, 255]], dtype='uint8')
            self.assertEqual(grid.raster_io(cog.get_mask(qa), 1, 0, 0, 3, 1, mask.ctypes.data, 3, 1,
                                            grid.TYPES['uint8'], 0, 0), 0)
            valid = cog.valid_pixels(qa, np.array([[0, 1, 255]], dtype='uint8'), (0, 0, 3, 1), 0, override=255)
            np.testing.assert_array_equal(valid, [[True, False, False]])

    def test_qa_override_replaces_native_marker_and_derived_mask(self):
        dtype = np.dtype('int16')
        params = (dtype, grid.Affine.identity(), grid.CRS.from_epsg(32650), 0)
        with grid.create_grid(b'', b'MEM', 3, 1, 2, *params) as src, grid.create_grid(b'', b'MEM', 3, 1, 1, *params) as dst:
            grid.write_band(src, 1, np.array([[31, 32, 33]], dtype=dtype))
            grid.write_band(src, 2, np.array([[0, 1, 255]], dtype=dtype))
            band, qa = grid.get_band(src, 1), grid.get_band(src, 2)
            self.assertEqual(cog.mask_flags(qa), cog.GMF_NODATA)
            for rule, expected in [({}, [0, 32, 33]), ({'nodata': 255}, [31, 32, 0])]:
                cog.copy_windows(dst, [(band, band, *cog.info(band))], 3, 1, dtype, 0, (qa, *cog.info(qa)),
                                 rule, base.worker.build_valid_mask, base.worker.QARule())
                np.testing.assert_array_equal(grid.read_band(dst, 1, 0, 0, 3, 1)[0], expected)


class CogAndGeoParquetTests(unittest.TestCase):
    decode = base.ScientificDecodeTests.decode
    rejection = base.ScientificDecodeTests.rejection

    def setUp(self):
        base.ScientificDecodeTests.setUp(self)
        generate(self.root)

    def test_cog_selection_mask_and_layout(self):
        bands = self.rejection('scene.cog.tif', 'cog', 'AMBIGUOUS_FORMAT_REQUEST', 'bands')
        self.assertEqual([item['description'] for item in bands['bands']], ['temperature', 'wind', 'quality'])
        choices = self.rejection('scene.cog.tif', 'cog', 'AMBIGUOUS_FORMAT_REQUEST', 'overview', bands=[2, 1])
        self.assertEqual(choices['overviews'][0]['shape'], [192, 256])
        result = self.decode('scene.cog.tif', 'cog', bands=[2, 1], overview=0,
                             qa_mask={'variable': 'quality', 'reject_bits': 8})
        self.assertEqual(result['shape'], [2, 192, 256])
        self.assertEqual(result['source_metadata']['overview'], 0)
        self.assertEqual(result['source_metadata']['cog']['layout'], 'COG')
        self.assertEqual(result['geotransform'], (1000, 40, 0, 9000, 0, -40))
        with grid.read_grid(self.output / 'decoded') as tif:
            np.testing.assert_array_equal(grid.read_band(tif, 1, 127, 0, 2, 1), [[32, -9999]])
            np.testing.assert_array_equal(grid.read_band(tif, 2, 127, 0, 2, 1), [[31, -9999]])
            self.assertEqual(grid.metadata(tif)[3][0][1], (256, 256))

    def test_cog_qa_nodata_override(self):
        with cog.open_cog(self.root / 'qa.cog.tif') as src:
            self.assertEqual(cog.info(grid.get_band(src, 2))[1], 0)
        result = self.decode('qa.cog.tif', 'cog', bands=[1], qa_mask={'variable': '2', 'nodata': 255})
        self.assertEqual(result['nodata'], 0)
        with grid.read_grid(self.output / 'decoded') as tif:
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 3, 1), [[31, 32, 0]])

    def test_single_band_cog_reprojection(self):
        project = Transformer.from_crs(3857, 4326, always_xy=True)
        bounds = [*project.transform(1000, 1320), *project.transform(11240, 9000)]
        result = self.decode('single.cog.tif', 'cog', crs='EPSG:4326',
                             target_grid={'bounds': bounds, 'width': 8, 'height': 6})
        self.assertEqual(result['crs'], 'EPSG:4326')
        self.assertEqual(result['shape'], [1, 6, 8])
        with grid.read_grid(self.output / 'decoded') as tif:
            np.testing.assert_array_equal(grid.read_band(tif, 1, 0, 0, 8, 6), 31)

    def test_geoparquet_geometry_ambiguity_bbox_and_reprojection(self):
        details = self.rejection('places.parquet', 'geoparquet', 'AMBIGUOUS_FORMAT_REQUEST', 'variable')
        self.assertEqual(details['geometry_columns'], ['geom', 'alternate'])
        result = self.decode('places.parquet', 'geoparquet', variable='geom', columns=['label'],
                             bbox=[20.5, 10.5, 21.5, 11.5], crs='EPSG:3857')
        self.assertEqual((result['geometry_column'], result['columns'], result['row_count']), ('geom', ['label', 'geom'], 1))
        self.assertEqual(result['source_metadata']['source_row_count'], 3)
        table = pq.read_table(self.output / 'decoded')
        self.assertEqual(table['label'].to_pylist(), ['two'])
        point = shapely.from_wkb(table['geom'][0].as_py())
        np.testing.assert_allclose([point.x, point.y], Transformer.from_crs(4326, 3857, always_xy=True).transform(21, 11))
        self.assertEqual(json.loads(table.schema.metadata[b'geo'])['primary_column'], 'geom')

    def test_native_point_encoding_defaults_to_crs84(self):
        schema = {'version': '1.1.0', 'primary_column': 'point', 'columns': {
            'point': {'encoding': 'point', 'geometry_types': ['Point']},
        }}
        point = pa.StructArray.from_arrays([pa.array([20., 21.]), pa.array([10., 11.])], names=['x', 'y'])
        table = pa.table({'point': point}, metadata={b'geo': json.dumps(schema).encode()})
        pq.write_table(table, self.root / 'native.geoparquet')
        result = self.decode('native.geoparquet', 'geoparquet')
        self.assertEqual(result['crs'], 'OGC:CRS84')
        self.assertEqual(result['bounds'], [20., 10., 21., 11.])
        actual = pq.read_table(self.output / 'decoded')
        self.assertEqual(shapely.from_wkb(actual['point'][1].as_py()).wkt, 'POINT (21 11)')

    def test_vector_output_drivers_and_empty_filter(self):
        for kind, suffix in [('geopackage', 'gpkg'), ('geojson', 'geojson')]:
            with self.subTest(kind=kind):
                name = 'decoded.' + suffix
                result = base.worker.decode({'format': 'geoparquet', 'path': str(self.root / 'places.parquet'),
                                        'product': name, 'input_path': 'places.parquet',
                                        'selectors': dict(max_decompressed_bytes=2**20, max_chunks=10,
                                                          variable='alternate', columns=['value'], output_format=kind)},
                                       self.output)
                self.assertEqual(result['artifact_kind'], kind)
                self.assertEqual(pyogrio.read_arrow(self.output / name)[1]['value'].to_pylist(), [1, 2, 3])
        result = self.decode('places.parquet', 'geoparquet', variable='geom', bbox=[0, 0, 1, 1])
        self.assertEqual(result['shape'], [0])
        self.assertEqual(result['bounds'], None)
