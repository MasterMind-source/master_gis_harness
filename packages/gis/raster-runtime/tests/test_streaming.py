import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock
import weakref

import numpy as np
from osgeo import gdal, osr


PACKAGE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('raster_runtime', PACKAGE / 'runtime.py')
runtime = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = runtime
spec.loader.exec_module(runtime)
gdal.UseExceptions()


class StreamingTest(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory(dir=PACKAGE))
        self.folder = Path(folder)

    def assert_refusal(self, code, operation):
        with self.assertRaises(runtime.Refusal) as error:
            operation()
        self.assertEqual(error.exception.code, code)

    def test_non_multiple_edges_and_band_order(self):
        width, height = 35, 19
        source = gdal.GetDriverByName('MEM').Create('', width, height, 1, gdal.GDT_UInt16)
        values = np.arange(width * height, dtype='uint16').reshape(height, width)
        with source:
            source.AddBand(gdal.GDT_Float32)
            source.GetRasterBand(1).WriteArray(values)
            source.GetRasterBand(2).WriteArray(values + 1000)
            source.GetRasterBand(2).SetDescription('second')
            source.GetRasterBand(2).SetNoDataValue(65535)
            chunks = runtime.iter_raster_windows(source, bands=(2, 1), window_size=(16, 12))
            windows = []
            for (x, y, w, h), (second, first) in chunks:
                windows.append((x, y, w, h))
                self.assertEqual((second.dtype, first.dtype), (np.float32, np.uint16))
                np.testing.assert_array_equal(first, values[y:y+h, x:x+w])
                np.testing.assert_array_equal(second, first + 1000)
            self.assertEqual(windows, [(0, 0, 16, 12), (16, 0, 16, 12), (32, 0, 3, 12),
                                       (0, 12, 16, 7), (16, 12, 16, 7), (32, 12, 3, 7)])
            selected = runtime.raster_metadata(source, bands=(2,))
            self.assertEqual(selected.bands, (runtime.BandMetadata(gdal.GDT_Float32, 65535, 'second'),))
            single = runtime.read_raster_window(source, windows[-1], bands=(2,))
            np.testing.assert_array_equal(single[0], values[12:, 32:] + 1000)
            self.assert_refusal('INVALID_BAND', lambda: next(runtime.iter_raster_windows(source, bands=(0,))))
            self.assert_refusal('INVALID_WINDOW', lambda: runtime.read_raster_window(source, (34, 18, 2, 1)))

    def test_window_budget_bounds_buffers_and_releases_previous_results(self):
        dataset = Mock(RasterXSize=100_003, RasterYSize=70_001, RasterCount=2)
        dataset.GetMetadataItem.return_value = None
        previous = []
        max_elements = 0

        def read(x, y, width, height):
            nonlocal max_elements
            array = np.empty((height, width), dtype='float32')
            previous.append(weakref.ref(array))
            max_elements = max(max_elements, array.size)
            return array

        band = Mock(DataType=gdal.GDT_Float32)
        band.GetBlockSize.return_value = (16, 16)
        band.ReadAsArray.side_effect = read
        dataset.GetRasterBand.return_value = band
        budget = 8192
        chunks = runtime.iter_raster_windows(dataset, window_size=(512, 512), memory_bytes=budget)
        for _ in range(64):
            _, arrays = next(chunks)
            self.assertEqual(sum(a.nbytes for a in arrays), budget)
            del arrays
            self.assertTrue(all(ref() is None for ref in previous))
        self.assertEqual(max_elements, 1024)
        self.assertEqual(band.ReadAsArray.call_count, 128)
        self.assert_refusal('INPUT_SIZE', lambda: next(runtime.iter_raster_windows(dataset, memory_bytes=1023)))
        self.assert_refusal('INPUT_SIZE', lambda: runtime.read_raster_window(dataset, (0, 0, 33, 33), memory_bytes=budget))
        dataset.GetMetadataItem.return_value = 'PIXEL'
        self.assert_refusal('INPUT_SIZE', lambda: next(runtime.iter_raster_windows(dataset, bands=(1,), memory_bytes=1024)))
        self.assertEqual(band.ReadAsArray.call_count, 128)

    def test_qa_and_nodata_mask(self):
        values = np.array([[-9999, np.nan, np.inf, -np.inf, 2, 3], [4, 5, 6, 7, 8, 9]], dtype='float32')
        qa = np.array([[4, 4, 4, 4, 4, 0], [4, 5, 15, 8, 12, 4]], dtype='uint8')
        expected = np.array([[0, 0, 0, 0, 1, 0], [1, 0, 0, 1, 0, 0]], dtype=bool)
        rule = runtime.QARule(bit_mask=0b1110, keep_values=(1, 2), reject_bits=1, bit_range=(2, 2))
        valid = runtime.build_valid_mask(values, nodata=-9999, valid_range=(2, 8), qa=qa, qa_rule=rule)
        self.assertEqual(valid.dtype, np.bool_)
        np.testing.assert_array_equal(valid, expected)
        np.testing.assert_array_equal(runtime.apply_valid_mask(values, valid).mask, ~expected)
        filled = runtime.apply_valid_mask(values, valid, fill=-9999)
        np.testing.assert_array_equal(filled, np.where(expected, values, -9999))
        self.assertEqual(filled.dtype, values.dtype)
        self.assertTrue(np.isnan(values[0, 1]))
        np.testing.assert_array_equal(runtime.build_valid_mask(values, nodata=np.nan), np.isfinite(values))
        signed = np.array([[-1, 0, 1]], dtype='int64')
        expect = np.array([[True, False, True]])
        for qa_words in (signed, signed.astype('>i8')):
            np.testing.assert_array_equal(runtime.build_valid_mask(signed, qa=qa_words,
                                          qa_rule=runtime.QARule(keep_values=(1, 2**64 - 1))), expect)
        np.testing.assert_array_equal(runtime.build_valid_mask(signed, qa=signed,
                                      qa_rule=runtime.QARule(bit_mask=1, keep_values=(1,))), expect)
        self.assert_refusal('INVALID_QA', lambda: runtime.build_valid_mask(values, qa=qa, qa_rule=runtime.QARule(bit_range=(7, 2))))
        self.assert_refusal('INVALID_NODATA', lambda: runtime.apply_valid_mask(qa, expected, fill=-1))
        masked_values = np.ma.array([[1, 2, 3]], mask=[[True, False, False]])
        masked_qa = np.ma.array([[0, 0, 0]], mask=[[False, True, False]])
        valid = runtime.build_valid_mask(masked_values, qa=masked_qa, qa_rule=runtime.QARule(keep_values=(0,)))
        self.assertIs(type(valid), np.ndarray)
        np.testing.assert_array_equal(runtime.apply_valid_mask(masked_values, valid, fill=-1), [[-1, -1, 3]])

    def test_tiled_write_readback_and_atomic_collision(self):
        target = self.folder / 'multi.tif'
        sr = osr.SpatialReference()
        sr.ImportFromEPSG(32650)
        metadata = runtime.RasterMetadata(35, 19, (
            runtime.BandMetadata(gdal.GDT_Float32, float('nan'), 'reflectance'),
            runtime.BandMetadata(gdal.GDT_Float32, float('nan'), 'quality'),
        ), (500000, 30, 0.5, 3400000, 0, -30), sr.ExportToWkt())
        windows = []

        def read(window):
            self.assertFalse(target.exists())
            x, y, width, height = window
            windows.append(window)
            values = np.arange(width, dtype='float32') + x + (np.arange(height, dtype='float32')[:, None] + y) * 35
            if x == y == 0:
                values[0, 0] = np.nan
            arrays = values, values + 2000
            self.assertLessEqual(sum(a.nbytes for a in arrays), 2304)
            return arrays

        output = runtime.write_geotiff(target, metadata, read, block_size=(32, 16), compression='deflate', memory_bytes=2304)
        self.assertEqual(output.block_size, (32, 16))
        self.assertEqual(output.compression, 'DEFLATE')
        self.assertEqual(windows[-1], (32, 18, 3, 1))
        self.assertTrue(np.isnan(output.samples[0, 0][0]))
        self.assertEqual(output.samples[34, 18], (664, 2664))
        with gdal.Open(str(target)) as dataset:
            for (x, y, w, h), (first, second) in runtime.iter_raster_windows(dataset):
                np.testing.assert_array_equal(second, first + 2000)
                y_values, x_values = np.ogrid[y:y+h, x:x+w]
                expected = (y_values * 35 + x_values).astype('float32')
                expected[expected == 0] = np.nan
                np.testing.assert_array_equal(first, expected)
        checksum_window = (1, 1, 8, 8)
        with gdal.Open(str(target)) as dataset:
            checksums = tuple(dataset.GetRasterBand(i).Checksum(*checksum_window) for i in (1, 2))
        readback = runtime.verify_geotiff(target, expected_metadata=metadata, expected_samples={(34, 18): (664, 2664)},
                                         checksum_window=checksum_window, expected_checksums=checksums)
        self.assertEqual(readback.checksums, checksums)
        self.assert_refusal('OUTPUT_QC_FAILED', lambda: runtime.verify_geotiff(target, expected_samples={(34, 18): (0, 0)}))
        self.assert_refusal('OUTPUT_QC_FAILED', lambda: runtime.verify_geotiff(target, checksum_window=checksum_window,
                                                                             expected_checksums=(-1, -1)))
        original = target.read_bytes()
        self.assert_refusal('OUTPUT_EXISTS', lambda: runtime.write_geotiff(
            target, metadata, lambda w: (np.ones((w[3], w[2]), dtype='float32'),) * 2))
        self.assertEqual(target.read_bytes(), original)
        self.assertEqual(list(self.folder.iterdir()), [target])

    def test_write_failure_discards_staging(self):
        target = self.folder / 'aborted.tif'
        metadata = runtime.RasterMetadata(34, 20, (runtime.BandMetadata(gdal.GDT_UInt16, 555),))

        def fail(window):
            if window[0] > 0:
                raise ValueError('source stopped')
            return (np.zeros((window[3], window[2]), dtype='uint16'),)

        with self.assertRaisesRegex(ValueError, 'source stopped'):
            runtime.write_geotiff(target, metadata, fail, block_size=(16, 16))
        self.assertEqual(list(self.folder.iterdir()), [])
        self.assert_refusal('INVALID_WINDOW', lambda: runtime.write_geotiff(target, metadata, lambda _: (), block_size=(16, 16)))
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_uint64_nodata_and_non_default_compression(self):
        target = self.folder / 'integer.tif'
        nodata = 2**64 - 1
        metadata = runtime.RasterMetadata(17, 17, (runtime.BandMetadata(gdal.GDT_UInt64, nodata, 'flag'),))
        result = runtime.write_geotiff(target, metadata, lambda w: (np.full((w[3], w[2]), nodata, dtype='uint64'),),
                                       compression='NONE', block_size=(16, 32))
        self.assertEqual(result.metadata, metadata)
        self.assertEqual(result.samples[16, 16], (nodata,))
        self.assertEqual(result.compression, 'NONE')
        integers = np.array([[nodata, nodata - 1]], dtype='uint64')
        np.testing.assert_array_equal(runtime.build_valid_mask(integers, nodata=nodata), [[False, True]])
        np.testing.assert_array_equal(runtime.build_valid_mask(integers, nodata=float(2**64)), [[True, True]])
        np.testing.assert_array_equal(runtime.build_valid_mask(integers, valid_range=(float(2**64), None)), [[False, False]])

    def test_complex_integer_band_retains_both_components(self):
        target = self.folder / 'complex.tif'
        metadata = runtime.RasterMetadata(3, 2, (runtime.BandMetadata(gdal.GDT_CInt32),))
        sample = complex(2147483647, -2147483647)
        values = np.full((2, 3), sample, dtype='complex128')
        result = runtime.write_geotiff(target, metadata, lambda _: (values,), block_size=(16, 16))
        self.assertEqual(result.samples[2, 1], (sample,))
        with gdal.Open(str(target)) as dataset:
            np.testing.assert_array_equal(runtime.read_raster_window(dataset, (0, 0, 3, 2))[0], values)
