"""Real GeoTIFF pixel oracles and rejection/cleanup regressions; stdlib unittest only."""
from contextlib import contextmanager
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import numpy as np
from osgeo import gdal, osr

PACKAGE = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('algebra_backend', PACKAGE / 'src/backend.py')
b = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(b)
RUNTIME_SPEC = importlib.util.spec_from_file_location('raster_runtime', PACKAGE.parent / 'raster-runtime' / 'runtime.py')
runtime = importlib.util.module_from_spec(RUNTIME_SPEC)
import sys
sys.modules[RUNTIME_SPEC.name] = runtime
RUNTIME_SPEC.loader.exec_module(runtime)
gdal.UseExceptions()
osr.UseExceptions()


def create(path, values, dtype=gdal.GDT_Float64, nodata=-9999, epsg=4326,
           transform=(10, 1, 0, 20, 0, -1), bands=1, internal_mask=None):
    values = np.asarray(values)
    ds = gdal.GetDriverByName('GTiff').Create(str(path), values.shape[1], values.shape[0], bands, dtype,
                                             options=['TILED=YES', 'BLOCKXSIZE=128', 'BLOCKYSIZE=128'])
    try:
        if epsg:
            ref = osr.SpatialReference()
            ref.ImportFromEPSG(epsg)
            ds.SetProjection(ref.ExportToWkt())
        if transform:
            ds.SetGeoTransform(transform)
        for i in range(1, bands + 1):
            band = ds.GetRasterBand(i)
            if nodata is not None:
                band.SetNoDataValue(nodata)
            band.WriteArray(values)
        if internal_mask is not None:
            ds.GetRasterBand(1).CreateMaskBand(gdal.GMF_PER_DATASET)
            ds.GetRasterBand(1).GetMaskBand().WriteArray(np.asarray(internal_mask, dtype=np.uint8))
    finally:
        ds.Close()


class RasterTest(unittest.TestCase):
    def test_cli_rejects_memory_below_cold_gdal_floor_before_import(self):
        job = copy.deepcopy(self.job)
        job['limits']['memoryBytes'] = 536870912
        path = Path(self.temp.name) / 'low-memory-job.json'
        path.write_text(json.dumps(job))
        result = subprocess.run([os.environ.get('GIS_PYTHON', '/usr/bin/python3'), '-I', '-B', str(runtime.__file__), '--backend', str(PACKAGE / 'src/backend.py'), '--job', str(path)], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Cold GDAL worker requires at least 1 GiB memoryBytes'})
        self.assertEqual(result.stderr, '')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='oracle-', dir=os.environ.get('GIS_TEST_TMP'))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'tmp').mkdir()
        self.values = np.arange(16, dtype=np.float64).reshape(4, 4)
        create(self.root / 'a.tif', self.values)
        self.job = {'root': str(self.root), 'trustedRoots': [str(self.root)], 'tempRoot': str(self.root / 'tmp'),
                    'limits': {'maxFileBytes': 67108864, 'maxCells': 10000000, 'memoryBytes': 1073741824,
                               'maxTempBytes': 268435456, 'timeoutMs': 30000},
                    'context': {'sessionId': 'oracle', 'callId': 'case'}}

    def algebra(self, **changes):
        q = {'tool': 'raster.algebra', 'inputs': [{'id': 'a', 'path': 'a.tif', 'band': 1}],
             'expression': 'a + 1', 'output': 'result', 'outputType': 'Float64',
             'outputNoData': {'value': -9999}, 'maskMode': 'all_inputs_valid', 'explicitMask': None, 'blockSize': 128}
        return {**q, **changes}

    def mask(self, path='mask.tif'):
        return {'path': path, 'band': 1, 'trueValues': [1], 'falseValues': [0], 'unknownValues': [255]}

    def reclass(self, **changes):
        q = {'tool': 'raster.mask_reclass', 'input': {'path': 'a.tif', 'band': 1}, 'mask': self.mask(),
             'mapping': [{'when': 'true', 'minInclusive': 0, 'maxExclusive': 8, 'class': 1},
                         {'when': 'true', 'minInclusive': 8, 'maxExclusive': 16, 'class': 2}],
             'unmapped': 'NoData', 'output': 'result', 'outputType': 'Byte', 'outputNoData': 255}
        return {**q, **changes}

    def run_job(self, request, **changes):
        return b.operate({**self.job, 'request': request, **changes}, runtime)

    def assert_clean(self, output='result'):
        self.assertFalse((self.root / output).exists())
        self.assertFalse(any(self.root.glob('.raster-algebra-*')))
        self.assertEqual(list((self.root / 'tmp').iterdir()), [])

    def refuse(self, request, code=None, **changes):
        with self.assertRaises(Exception) as caught:
            self.run_job(request, **changes)
        if code:
            self.assertEqual(getattr(caught.exception, 'code', None), code, str(caught.exception))
        self.assert_clean(request['output'])
        return caught.exception

    def read(self, name='result'):
        ds = gdal.Open(str(self.root / name / 'image.tif'))
        try:
            return ds.ReadAsArray()
        finally:
            ds.Close()

    def assert_receipt(self, receipt):
        image = self.root / receipt['output']['path']
        self.assertEqual(hashlib.sha256(image.read_bytes()).hexdigest(), receipt['output']['sha256'])
        self.assertEqual(json.loads((self.root / receipt['manifest']).read_text()), receipt)
        self.assertEqual(receipt['qc']['valid'] + receipt['qc']['nodata'], receipt['qc']['pixels'])
        self.assertTrue(receipt['qc']['readbackVerified'])
        self.assertTrue(receipt['qc']['inputHashesVerified'])
        self.assertFalse(any(self.root.glob('.raster-algebra-*')))
        self.assertEqual(list((self.root / 'tmp').iterdir()), [])

    def test_exact_4x4_oracle_and_manifest_hash(self):
        receipt = self.run_job(self.algebra(expression='(a * 2 + 6) / 2 - a % 3'))
        expected = np.array([[3, 3, 3, 6], [6, 6, 9, 9], [9, 12, 12, 12], [15, 15, 15, 18]], dtype=float)
        np.testing.assert_array_equal(self.read(), expected)
        self.assertEqual(receipt['qc']['valid'], 16)
        self.assertEqual(receipt['qc']['blocks'], 1)
        self.assert_receipt(receipt)

    def test_256_multiblock_oracle(self):
        values = np.arange(65536, dtype=float).reshape(256, 256)
        create(self.root / 'large.tif', values)
        q = self.algebra(inputs=[{'id': 'a', 'path': 'large.tif', 'band': 1}], expression='where(a >= 32768, a - 32768, a + 2)')
        receipt = self.run_job(q)
        expected = np.concatenate((np.arange(32768) + 2, np.arange(32768))).reshape(256, 256)
        np.testing.assert_array_equal(self.read(), expected)
        self.assertEqual(receipt['qc']['blocks'], 4)
        self.assert_receipt(receipt)

    def test_public_fixture_sha_license_and_pixels(self):
        data = PACKAGE / 'tests/data/public'
        records = json.loads((data / 'sources.json').read_text())['records']
        for record in records:
            raw = (data / record['file']).read_bytes()
            self.assertEqual(hashlib.sha256(raw).hexdigest(), record['sha256'])
            self.assertEqual(len(raw), record['sizeBytes'])
        self.assertIn('Permission is hereby granted', (data / 'LICENSE.TXT').read_text())
        shutil.copyfile(data / 'byte.tif', self.root / 'public.tif')
        receipt = self.run_job(self.algebra(inputs=[{'id': 'a', 'path': 'public.tif', 'band': 1}], expression='a', outputType='UInt16', outputNoData={'value': 65535}))
        ds = gdal.Open(str(self.root / 'public.tif'))
        try:
            np.testing.assert_array_equal(self.read(), ds.ReadAsArray())
        finally:
            ds.Close()
        self.assertEqual(receipt['qc']['valid'], 400)
        self.assert_receipt(receipt)

    def test_valid_where_nan_nodata_and_zero(self):
        values = self.values.copy()
        values[0, 1], values[0, 2], values[0, 3] = np.nan, -9999, np.inf
        create(self.root / 'a.tif', values)
        receipt = self.run_job(self.algebra(expression='where(valid(a) && !(a < 0), a, nodata())'))
        expected = self.values.copy()
        expected[0, 1:4] = -9999
        np.testing.assert_array_equal(self.read(), expected)
        self.assertEqual(receipt['qc']['inputInvalid'], 3)
        self.assertEqual(receipt['qc']['valid'], 13)
        self.assert_receipt(receipt)

    def test_validity_is_independent_only_when_requested(self):
        a = self.values.copy()
        a[0] = [-9999, np.nan, np.inf, -8]
        create(self.root / 'a.tif', a)
        mask = np.full((4, 4), 255)
        mask[1, 0] = 0
        create(self.root / 'b.tif', self.values, internal_mask=mask)
        domain = np.ones((4, 4))
        domain[2] = [0, 255, -9999, 1]
        create(self.root / 'mask.tif', domain)
        inputs = [{'id': 'a', 'band': 1, 'path': 'a.tif', 'missingValues': [-8, 8]},
                  {'id': 'b', 'band': 1, 'path': 'b.tif', 'missingValues': [5, 6]}]
        expression = 'where(valid(a), where(valid(b), 1, 2), 3)'
        for mode in ('all_inputs_valid', 'explicit_mask', 'per_input_validity'):
            q = self.algebra(inputs=inputs, expression=expression, output=mode, maskMode=mode,
                             explicitMask=None if mode == 'all_inputs_valid' else self.mask())
            receipt = self.run_job(q)
            expected = np.ones((4, 4))
            expected[0] = expected[2, 0] = 3
            expected[1, :3] = 2
            if mode != 'per_input_validity':
                expected[expected > 1] = -9999
            if mode != 'all_inputs_valid':
                expected[2, :3] = -9999
                self.assertEqual([receipt['qc'][k] for k in ('maskTrue', 'maskFalse', 'maskUnknown')], [13, 1, 2])
            np.testing.assert_array_equal(self.read(mode), expected)
            self.assertEqual(receipt['qc']['inputInvalid'], 8)
            self.assert_receipt(receipt)

        receipt = self.run_job(self.algebra(inputs=inputs, maskMode='per_input_validity',
                                            expression='where(valid(b), a, 42)'))
        expected = self.values.copy()
        expected[0] = expected[2, 0] = -9999
        expected[1, :3] = 42
        np.testing.assert_array_equal(self.read(), expected)
        self.assert_receipt(receipt)

    def test_selected_ratio_threshold_includes_equality_and_avoids_zero_division(self):
        create(self.root / 'den.tif', [[0, -1, 2, 2, 2, 2]])
        create(self.root / 'num.tif', [[2, 2, 6, 7, -1, -9]])
        inputs = [dict(id='den', path='den.tif', band=1), dict(id='num', path='num.tif', band=1, missingValues=[-9])]
        expression = ('where(valid(num), where(num >= 0, '
                      'where(den > 0, where(num / den <= 3, 4, 3), 3), 2), 1)')
        receipt = self.run_job(self.algebra(inputs=inputs, expression=expression, maskMode='per_input_validity'))
        np.testing.assert_array_equal(self.read(), [[3, 3, 4, 3, 2, 1]])
        self.assertEqual(receipt['qc']['arithmeticInvalid'], 0)
        self.assert_receipt(receipt)

    def test_missing_values_and_domain_refusals(self):
        for values in ([], [1, 1.0], [True], ['1'], [None], [np.inf], [np.nan], list(range(257)), None):
            source = dict(self.algebra()['inputs'][0], missingValues=values)
            self.refuse(self.algebra(inputs=[source], maskMode='per_input_validity'), 'SCHEMA_INVALID')
        create(self.root / 'mask.tif', self.values)
        self.refuse(self.algebra(maskMode='per_input_validity', explicitMask=self.mask()), 'MASK_ENCODING_INVALID')
        self.refuse(self.algebra(maskMode='per_input_validity', explicitMask=dict(self.mask(), missingValues=[1])),
                    'SCHEMA_INVALID')

    def test_nan_preserve_and_missing_or_mixed_nodata(self):
        create(self.root / 'a.tif', np.where(self.values == 0, np.nan, self.values), nodata=np.nan)
        receipt = self.run_job(self.algebra(outputNoData='preserve_or_explicit'))
        self.assertTrue(np.isnan(self.read()[0, 0]))
        self.assertEqual(receipt['output']['noData'], 'NaN')
        self.assert_receipt(receipt)
        shutil.rmtree(self.root / 'result')
        create(self.root / 'a.tif', self.values, nodata=None)
        self.refuse(self.algebra(outputNoData='preserve_or_explicit'), 'NODATA_AMBIGUOUS')
        create(self.root / 'a.tif', self.values)
        create(self.root / 'b.tif', self.values, nodata=-8888)
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 1}, {'id': 'b', 'path': 'b.tif', 'band': 1}], outputNoData='preserve_or_explicit'), 'NODATA_AMBIGUOUS')

    def test_division_modulo_overflow_and_where_selected_branch(self):
        receipt = self.run_job(self.algebra(expression='1 / a'))
        self.assertEqual(self.read()[0, 0], -9999)
        self.assertEqual(receipt['qc']['arithmeticInvalid'], 1)
        self.assert_receipt(receipt)
        receipt = self.run_job(self.algebra(output='selected', expression='where(a == 0, 5, 1 / a)'))
        self.assertEqual(self.read('selected')[0, 0], 5)
        self.assertEqual(receipt['qc']['arithmeticInvalid'], 0)
        create(self.root / 'a.tif', np.full((4, 4), 1e308))
        receipt = self.run_job(self.algebra(output='overflow', expression='a * a'))
        self.assertEqual(receipt['qc']['arithmeticInvalid'], 16)
        self.assertEqual(receipt['qc']['nodata'], 16)
        receipt = self.run_job(self.algebra(output='modulo', expression='a % (a - a)'))
        self.assertEqual(receipt['qc']['arithmeticInvalid'], 16)

    def test_boolean_numeric_types_and_chained_compare(self):
        receipt = self.run_job(self.algebra(expression='where((0 <= a < 5) || (a == 15), -a, +a)'))
        expected = self.values.copy()
        expected.flat[:5] *= -1
        expected.flat[15] *= -1
        np.testing.assert_array_equal(self.read(), expected)
        self.assert_receipt(receipt)
        receipt = self.run_job(self.algebra(output='boolean', expression='a >= 8', outputType='Byte', outputNoData={'value': 255}))
        np.testing.assert_array_equal(self.read('boolean'), (self.values >= 8).astype('uint8'))
        for expression in ('a and a', 'where(a, 1, 2)', '(a > 0) + 1', 'not a', 'where(a>0, a, valid(a))'):
            self.refuse(self.algebra(output='invalid', expression=expression), 'EXPRESSION_NOT_ALLOWED')

    def test_mask_tristate_nodata_and_half_open_boundaries(self):
        mask = np.array([[1, 0, 255, -9], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1]], dtype=float)
        create(self.root / 'mask.tif', mask, nodata=-9)
        receipt = self.run_job(self.reclass())
        expected = np.array([[1, 255, 255, 255], [1, 1, 1, 1], [2, 2, 2, 2], [2, 2, 2, 2]], dtype='uint8')
        np.testing.assert_array_equal(self.read(), expected)
        self.assertEqual([receipt['qc'][k] for k in ('maskTrue', 'maskFalse', 'maskUnknown')], [13, 1, 2])
        self.assertEqual(receipt['qc']['classes'], {'1': 5, '2': 8})
        self.assert_receipt(receipt)
        receipt = self.run_job(self.algebra(output='masked', maskMode='explicit_mask', explicitMask=self.mask()))
        expected = self.values + 1
        expected[0, 1:4] = -9999
        np.testing.assert_array_equal(self.read('masked'), expected)
        self.assertEqual(receipt['qc']['maskUnknown'], 2)

    def test_mask_nan_nodata_unmapped_and_source_invalid(self):
        create(self.root / 'mask.tif', np.array([[1, 1, 1, np.nan], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1]]), nodata=np.nan)
        values = self.values.copy()
        values[0, 0] = -9999
        create(self.root / 'a.tif', values)
        receipt = self.run_job(self.reclass(mapping=[{'when': 'true', 'minInclusive': 1, 'maxExclusive': 8, 'class': 3}]))
        self.assertEqual(receipt['qc']['maskUnknown'], 1)
        self.assertEqual(receipt['qc']['inputInvalid'], 1)
        self.assertEqual(receipt['qc']['unmapped'], 8)
        self.assertEqual(receipt['qc']['classes'], {'3': 6})
        self.assert_receipt(receipt)

    def test_mask_encoding_complete_disjoint_and_explicit_presence(self):
        create(self.root / 'mask.tif', np.full((4, 4), 2))
        self.refuse(self.reclass(), 'MASK_ENCODING_INVALID')
        mask = self.mask()
        mask['falseValues'] = [1]
        self.refuse(self.reclass(mask=mask), 'MASK_ENCODING_INVALID')
        self.refuse(self.algebra(explicitMask=self.mask()), 'SCHEMA_INVALID')
        self.refuse(self.algebra(maskMode='explicit_mask'), 'SCHEMA_INVALID')

    def test_mapping_overlap_empty_nonfinite_dtype_and_false_refused(self):
        create(self.root / 'mask.tif', np.ones((4, 4)))
        for mapping in ([{'when': 'true', 'minInclusive': 0, 'maxExclusive': 8, 'class': 1}, {'when': 'true', 'minInclusive': 7, 'maxExclusive': 9, 'class': 2}],
                        [{'when': 'true', 'minInclusive': 0, 'maxExclusive': 0, 'class': 1}],
                        [{'when': 'true', 'minInclusive': 0, 'maxExclusive': np.inf, 'class': 1}],
                        [{'when': 'false', 'minInclusive': 0, 'maxExclusive': 8, 'class': 1}]):
            self.refuse(self.reclass(mapping=mapping), 'SCHEMA_INVALID')
        for code in (-1, 256, 255):
            self.refuse(self.reclass(mapping=[{'when': 'true', 'minInclusive': 0, 'maxExclusive': 8, 'class': code}]), 'OUTPUT_RANGE')
        self.refuse(self.reclass(outputNoData=256), 'NODATA_AMBIGUOUS')

    def test_output_range_fraction_sentinel_collision(self):
        for changes in ({'expression': 'a + 256', 'outputType': 'Byte', 'outputNoData': {'value': 255}},
                        {'expression': 'a / 2', 'outputType': 'Int16'},
                        {'expression': 'a * a', 'outputType': 'Float32'}):
            if changes['outputType'] == 'Float32':
                create(self.root / 'a.tif', np.full((4, 4), 1e30))
            self.refuse(self.algebra(**changes), 'OUTPUT_RANGE')
        create(self.root / 'a.tif', self.values)
        self.refuse(self.algebra(outputNoData={'value': 1}), 'NODATA_AMBIGUOUS')
        self.refuse(self.algebra(outputType='Byte', outputNoData={'value': -1}), 'NODATA_AMBIGUOUS')
        self.refuse(self.algebra(outputType='Float32', outputNoData={'value': 0.1}), 'NODATA_AMBIGUOUS')

    def test_grids_crs_shape_transform_rotation_missing_and_band(self):
        variants = [{'epsg': 3857}, {'transform': (11, 1, 0, 20, 0, -1)}, {'transform': (10, 1, .1, 20, 0, -1)}, {'epsg': None}, {'transform': None}]
        for variant in variants:
            create(self.root / 'b.tif', self.values, **variant)
            self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 1}, {'id': 'b', 'path': 'b.tif', 'band': 1}]), 'CRS_UNKNOWN' if variant.get('epsg', 4326) is None or variant.get('transform', True) is None else 'GRID_MISMATCH')
        create(self.root / 'b.tif', np.zeros((3, 4)))
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 1}, {'id': 'b', 'path': 'b.tif', 'band': 1}]), 'GRID_MISMATCH')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 2}]), 'BAND_INVALID')
        create(self.root / 'mask.tif', self.values, epsg=3857)
        self.refuse(self.reclass(), 'GRID_MISMATCH')

    def test_native_internal_validity_mask(self):
        mask = np.full((4, 4), 255, dtype=np.uint8)
        mask[0, 0] = 0
        create(self.root / 'a.tif', self.values, internal_mask=mask)
        receipt = self.run_job(self.algebra())
        self.assertEqual(receipt['qc']['valid'], 15)
        self.assertEqual(self.read()[0, 0], -9999)
        self.assert_receipt(receipt)

    def test_paths_traversal_uri_absolute_and_output_authorization(self):
        for path in ('../a.tif', '/a.tif', 'https://x/a.tif', 'file:///a.tif', '/vsimem/a.tif', 'x/../a.tif', 'x\\a.tif'):
            self.refuse(self.algebra(inputs=[{'id': 'a', 'path': path, 'band': 1}]))
        for path in ('../result', '/result', 'https://x/result', 'x/../result'):
            with self.assertRaises(Exception):
                self.run_job(self.algebra(output=path))
            self.assert_clean()
        (self.root / 'allowed').mkdir()
        self.refuse(self.algebra(), trustedRoots=[str(self.root / 'allowed')])
        shutil.copyfile(self.root / 'a.tif', self.root / 'allowed/a.tif')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'allowed/a.tif', 'band': 1}]), trustedRoots=[str(self.root / 'allowed')])
        self.assert_clean()

    def test_links_nonregular_external_sidecar_and_parent_links(self):
        (self.root / 'link.tif').symlink_to(self.root / 'a.tif')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'link.tif', 'band': 1}]))
        os.link(self.root / 'a.tif', self.root / 'hard.tif')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'hard.tif', 'band': 1}]), 'PATH_DENIED')
        (self.root / 'hard.tif').unlink()
        (self.root / 'folder.tif').mkdir()
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'folder.tif', 'band': 1}]))
        os.mkfifo(self.root / 'fifo.tif')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'fifo.tif', 'band': 1}]))
        (self.root / 'linkdir').symlink_to(self.root, target_is_directory=True)
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'linkdir/a.tif', 'band': 1}]))
        self.refuse(self.algebra(output='linkdir/result'))
        (self.root / 'a.tif.aux.xml').write_text('<PAMDataset/>')
        self.refuse(self.algebra())

    def test_input_equals_output_and_existing_output_never_overwritten(self):
        original = (self.root / 'a.tif').read_bytes()
        with self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra(output='a.tif'))
        self.assertEqual(caught.exception.code, 'PATH_DENIED')
        self.assertEqual((self.root / 'a.tif').read_bytes(), original)
        (self.root / 'result').mkdir()
        (self.root / 'result/keep').write_text('keep')
        with self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra())
        self.assertEqual(caught.exception.code, 'OUTPUT_EXISTS')
        self.assertEqual(list((self.root / 'result').iterdir()), [self.root / 'result/keep'])
        self.assertEqual(list((self.root / 'tmp').iterdir()), [])

    def test_input_mutation_replacement_and_hash_checked(self):
        original = b.read_block
        for replacement in (False, True):
            touched = [False]
            def mutate(*args):
                result = original(*args)
                if not touched[0]:
                    touched[0] = True
                    if replacement:
                        (self.root / 'a.tif').unlink()
                        create(self.root / 'a.tif', self.values + 2)
                    else:
                        with (self.root / 'a.tif').open('r+b') as stream:
                            stream.seek(-1, 2)
                            stream.write(b'X')
                return result
            with patch.object(b, 'read_block', mutate):
                self.refuse(self.algebra(), 'INPUT_CHANGED')
            create(self.root / 'a.tif', self.values)

    def test_publish_failure_race_and_readback_corruption(self):
        def fail(*args):
            raise OSError('injected publication failure')
        with patch.object(runtime, 'no_replace', fail):
            self.refuse(self.algebra())
        publish = runtime.no_replace
        def race(parent, staged, leaf):
            (self.root / 'result').mkdir()
            (self.root / 'result/keep').write_text('winner')
            return publish(parent, staged, leaf)
        with patch.object(runtime, 'no_replace', race), self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra())
        self.assertEqual(caught.exception.code, 'OUTPUT_EXISTS')
        self.assertEqual((self.root / 'result/keep').read_text(), 'winner')
        shutil.rmtree(self.root / 'result')
        self.assert_clean()
        describe = runtime.describe
        def corrupt(path, *args):
            desc = describe(path, *args)
            ds = gdal.Open(str(path), gdal.GA_Update)
            try:
                ds.GetRasterBand(1).WriteArray(np.array([[222.0]]), 0, 0)
            finally:
                ds.Close()
            return desc
        with patch.object(runtime, 'describe', corrupt):
            self.refuse(self.algebra(), 'OUTPUT_QC_FAILED')

    def test_budgets_and_cancellation_cleanup(self):
        for changes in ({'maxFileBytes': 16}, {'maxCells': 8}, {'maxTempBytes': 64}, {'memoryBytes': 1}):
            self.refuse(self.algebra(), 'RESOURCE_LIMIT', limits={**self.job['limits'], **changes})
        (self.root / 'tmp/cancelled').write_text('cancelled')
        with self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra())
        self.assertEqual(caught.exception.code, 'CANCELLED')
        (self.root / 'tmp/cancelled').unlink()
        self.assert_clean()
        original = b.read_block
        def cancel(*args):
            values = original(*args)
            (self.root / 'tmp/cancelled').write_text('cancelled')
            return values
        with patch.object(b, 'read_block', cancel), self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra())
        self.assertEqual(caught.exception.code, 'CANCELLED')
        (self.root / 'tmp/cancelled').unlink()
        self.assert_clean()
        with patch.object(b.time, 'monotonic', side_effect=[0, 999999]), self.assertRaises(b.Refusal) as caught:
            self.run_job(self.algebra())
        self.assertEqual(caught.exception.code, 'TIMEOUT')
        self.assert_clean()

    def test_ast_injection_complexity_ids_and_input_count(self):
        expressions = ('__import__("os").system("id")', 'a.__class__', 'a[0]', '[a]', '{a:1}', '(a,a)', 'lambda: a',
                       '[x for x in a]', 'sum(a)', 'where.__call__(a,1,2)', 'where(a>0,1,2,3)', 'valid(a+1)',
                       'valid(x)', 'nodata()', 'a + nodata()', 'where(a>0,nodata()+1,a)', 'True', '"a"', 'None',
                       '1e999', 'a ** 2', 'a // 2', '(a := 1)', 'a if a else a', 'where(a>0, a, a, x=1)')
        for expression in expressions:
            with self.subTest(expression=expression):
                self.refuse(self.algebra(expression=expression))
        for expression in ('+' * 33 + 'a', '+'.join(['a'] * 40), 'a' + ' ' * 1024, 'a' + 'é' * 512):
            self.refuse(self.algebra(expression=expression), 'EXPRESSION_LIMIT')
        for identifier in ('a-b', 'A', 'where', 'a' * 17, '__class__'):
            self.refuse(self.algebra(inputs=[{'id': identifier, 'path': 'a.tif', 'band': 1}]), 'SCHEMA_INVALID')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 1}] * 9), 'RESOURCE_LIMIT')
        self.refuse(self.algebra(inputs=[{'id': 'a', 'path': 'a.tif', 'band': 1}] * 2), 'SCHEMA_INVALID')
        self.refuse(self.algebra(extra=True), 'SCHEMA_INVALID')


if __name__ == '__main__':
    unittest.main(verbosity=2)
