"""Run with system Python, GDAL, PyQGIS and Linux CJK fonts."""
from hashlib import sha256
from itertools import combinations
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from osgeo import gdal, ogr, osr
from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import backend
from files import Refusal
from thematic import classify, page_size, select_font, validate_style

gdal.UseExceptions()
BOUNDS = [-.25, -.1, 0, .1, .25]
CODES = [20, 10, 30, 60, 50, 40]
STYLE = dict(schemaVersion=2, upperBounds=BOUNDS, classCodes=CODES,
             classes=[dict(label=f'变化 {i}', color=color) for i, color in enumerate(
                 ['#800000', '#aa0033', '#ff9966', '#66ff99', '#33aa00', '#008000'])],
             noData=dict(label='非林区', color='#ffffff'))


def raster(values, path='', origin=450000):
    driver = gdal.GetDriverByName('GTiff' if path else 'MEM')
    data = driver.Create(str(path), values.shape[1], values.shape[0], 1,
                         gdal.GDT_Float64 if values.dtype.kind == 'f' else gdal.GDT_UInt16)
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(32613)
    data.SetSpatialRef(crs)
    data.SetGeoTransform([origin, 30, 0, 4400000, 0, -30])
    band = data.GetRasterBand(1)
    band.SetNoDataValue(-999 if values.dtype.kind == 'f' else 0)
    band.WriteArray(values)
    return data


class FixedOverlay(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        with raster(np.array([[1, 2], [2, 1]]), self.root / 'base.tif'):
            pass
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(32613)
        with ogr.GetDriverByName('GPKG').CreateDataSource(str(self.root / 'overlay.gpkg')) as overlay:
            geom = ogr.CreateGeometryFromWkt(
                'POLYGON ((450005 4399995, 450045 4399995, 450045 4399955, 450005 4399995))')
            for name in ('flood_areas', '洪涝区'):
                layer = overlay.CreateLayer(name, crs, ogr.wkbPolygon)
                feature = ogr.Feature(layer.GetLayerDefn())
                feature.SetGeometry(geom)
                layer.CreateFeature(feature)
        self.style = dict(schemaVersion=1, breaks=[1.5], labels=['低风险', '高风险'],
                          colors=['#87aade', '#af3718'], noData=dict(label='无数据', color='#ffffff'))
        self.style_path = self.root / 'style.json'
        self.write_style()
        self.args = dict(raster='base.tif', style='style.json', overlay='overlay.gpkg', overlayLayer='flood_areas',
                         title='Parcel 洪涝风险图', output='map.png')

    def write_style(self):
        self.style_path.write_text(json.dumps(self.style, ensure_ascii=False), encoding='utf-8')

    def job(self, **overrides):
        return dict(args=dict(self.args, **overrides), tool=backend.TOOL, context=dict(sessionId='test', callId='one'),
                    root=str(self.root), trustedRoots=[str(self.root)],
                    limits=dict(maxFileBytes=8 << 20, maxOutputBytes=8 << 20, memoryBytes=1 << 30))

    def run_worker(self, **overrides):
        from qgis.core import Qgis

        job = dict(self.job(**overrides), qgisPrefix='/usr', qgisVersion=Qgis.QGIS_VERSION)
        with TemporaryDirectory() as folder:
            request = Path(folder) / 'job.json'
            request.write_text(json.dumps(job, ensure_ascii=False), encoding='utf-8')
            process = subprocess.run([sys.executable, '-B', backend.__file__, '--job', str(request)],
                                     cwd=folder, capture_output=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr.decode(errors='replace'))
        receipt = json.loads(process.stdout)
        self.assertTrue(receipt['success'], receipt)
        return receipt

    def assert_refused(self, code, **overrides):
        with TemporaryDirectory() as folder, self.assertRaises(Refusal) as caught:
            backend.execute(self.job(**overrides), Path(folder))
        self.assertEqual(caught.exception.code, code)
        self.assertFalse((self.root / overrides.get('output', self.args['output'])).exists())

    def test_chinese_overlay_title_and_legend_publish_png(self):
        self.style['locale'] = 'zh-CN'
        self.write_style()
        receipt = self.run_worker()
        self.assertEqual((receipt['tool'], receipt['callId']), ('map.produce', 'one'))
        self.assertEqual(receipt['map']['title'], self.args['title'])
        self.assertTrue(receipt['map']['overlay'])
        self.assertEqual(receipt['map']['legendTitle'], '栅格分类')
        self.assertEqual([row['label'] for row in receipt['map']['legend']], ['低风险', '高风险', '无数据'])
        png = self.root / 'map.png'
        self.assertGreater(png.stat().st_size, 0)
        self.assertEqual(receipt['output'], dict(path='map.png', sizeBytes=png.stat().st_size,
                                                sha256=sha256(png.read_bytes()).hexdigest(), mediaType='image/png'))
        with Image.open(png) as image:
            self.assertEqual((image.format, image.size), ('PNG', (1260, 840)))
            image.verify()
        self.style['labels'] = ['浅水区', '深水区']
        self.write_style()
        self.run_worker(title='Parcel 森林变化图', output='other.png')
        # Replacing equal-length Chinese text changes the rendered title and legend.
        with Image.open(png) as first, Image.open(self.root / 'other.png') as second:
            for region in ((0, 0, 1260, 100), (910, 160, 1260, 680)):
                self.assertNotEqual(first.crop(region).tobytes(), second.crop(region).tobytes())

    def test_title_at_character_limit_fits_page(self):
        title = '洪' * 80
        self.assertEqual(self.run_worker(title=title)['map']['title'], title)
        with Image.open(self.root / 'map.png') as image:
            header = image.crop((0, 0, 1260, 100)).convert('RGB')
            background = Image.new('RGB', header.size, header.getpixel((0, 0)))
            left, _, right, _ = ImageChops.difference(header, background).getbbox()
            self.assertGreater(right - left, 900)
            self.assertLessEqual(right, 1212)

    def test_title_rejects_controls_and_excessive_length(self):
        for invalid in ('洪涝\n风险', '洪涝\x00风险', '洪涝\x85风险', '洪涝\u202e风险', '洪涝\u2028风险', '洪' * 81):
            with self.subTest(title=invalid):
                self.assert_refused('INPUT', title=invalid)

    def test_overlay_layer_and_output_names_require_ascii(self):
        self.assert_refused('OVERLAY', overlayLayer='洪涝区')
        self.assert_refused('PATH', output='洪涝图.png')

    def test_legend_rejects_controls_and_excessive_length(self):
        self.style['labels'][0] = '低\t风险'
        self.write_style()
        self.assert_refused('STYLE')
        self.style['labels'][0] = '低风险'
        self.style['noData']['label'] = '无' * 41
        self.write_style()
        self.assert_refused('STYLE')


class Thematic(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.temp = self.root / 'private'
        self.temp.mkdir()
        (self.root / '成图').mkdir()
        (self.root / 'style.json').write_text(json.dumps(STYLE))
        with raster(np.array([CODES, CODES, CODES, [0]*6]), self.root / 'codes.tif'):
            pass
        self.args = dict(layoutVersion=2, raster='codes.tif', style='style.json', title='森林变化图',
                         subtitle='六级面积统计 100%', unit='公顷', output='成图/变化.png',
                         widthMm=297, heightMm=210, dpi=300)
        self.job = dict(args=self.args, tool=backend.TOOL, context=dict(sessionId='test', callId='one'),
                        root=str(self.root), trustedRoots=[str(self.root)], qgisVersion='test',
                        limits=dict(maxFileBytes=256 << 20, maxOutputBytes=8 << 20))

    def reject(self, code, operation, *args):
        with self.assertRaises(Refusal) as caught:
            operation(*args)
        self.assertEqual(caught.exception.code, code)
        self.assertFalse((self.root / self.args['output']).exists())

    def test_threshold_equality_goes_to_upper_class_and_matches_nonsequential_codes(self):
        values = raster(np.array([[-.5, *BOUNDS, .35, -999]]))
        coded = raster(np.array([[*CODES, CODES[-1], 0]]))
        expected = [[1, 2, 3, 4, 5, 6, 6, 0]]
        for source, mode in [(values, 'values'), (coded, 'codes')]:
            self.assertEqual(classify(source, None, STYLE, mode)[0].tolist(), expected)
        self.reject('CODES', classify, values, None, STYLE, 'codes')
        self.reject('CODES', classify, raster(np.array([[77]])), None, STYLE, 'codes')
        self.reject('STYLE', validate_style, dict(STYLE, classCodes=[1]*6))

    def test_mask_is_independent_and_must_align(self):
        data = raster(np.array([[20, 10, 0]]))
        mask = np.array([[0, 1, 1]])
        result, counts, n = classify(data, raster(mask), STYLE, 'codes')
        self.assertEqual((result.tolist(), counts, n), ([[1, 7, 7]], [1, 1, 0, 0, 0, 0], 2))
        self.reject('QA_GRID', classify, data, raster(mask, origin=450001), STYLE, 'codes')
        self.reject('QA_MASK', classify, data, raster(mask*2), STYLE, 'codes')

    def test_dimensions_and_pixels_have_separate_limits(self):
        for width, height in [(420, 210), (350, 350)]:
            self.reject('PIXEL_LIMIT', page_size, dict(self.args, widthMm=width, heightMm=height))
        self.reject('LAYOUT', page_size, dict(self.args, dpi=301))

    def test_glyph_refusal(self):
        self.reject('MISSING_GLYPH', select_font, ['森林', chr(0x10ffff)])

    def test_refuse_before_link_for_png_or_complete_receipt(self):
        # A long host call ID makes a real success receipt larger than this small PNG.
        self.args.update(dpi=96, widthMm=210, heightMm=160)
        for budget in (100, 45000):
            with self.subTest(budget=budget), TemporaryDirectory() as folder:
                self.job['limits']['maxOutputBytes'] = budget
                self.job['context']['callId'] = 'x' * 50000
                with patch.object(backend, 'publish', side_effect=AssertionError('publication attempted')):
                    self.reject('OUTPUT_SIZE', backend.execute, self.job, Path(folder))
                self.assertEqual((Path(folder)/'map.png').stat().st_size > budget, budget == 100)

    def test_legacy_parallel_arrays(self):
        file = self.root / 'old.json'
        file.write_text(json.dumps(dict(schemaVersion=1, breaks=[5], labels=['low', 'high'],
                                        colors=['#112233', '#334455'], noData=STYLE['noData'])))
        self.assertEqual(backend.read_style(SimpleNamespace(destination=file))['breaks'], [5])

    def test_containment_and_version(self):
        (self.root / 'link').symlink_to(self.temp)
        for path, code in [('link/test.png', 'SYMLINK'), ('../test.png', 'PATH')]:
            self.args['output'] = path
            self.reject(code, backend.execute, self.job, self.temp)
        self.args.clear()
        self.args.update(title='test', raster='codes.tif', style='style.json', output='out.png')
        self.reject('STYLE', backend.execute, self.job, self.temp)

    def test_parent_replaced_during_staging(self):
        from files import hash_stream
        destination = self.root / '成图'

        def move_after_copy(stream, limit, target=None):
            result = hash_stream(stream, limit, target)
            if target is None:
                destination.rename(self.root / 'moved')
                destination.mkdir()
            return result

        with patch('files.hash_stream', side_effect=move_after_copy):
            self.reject('OUTPUT_CHANGED', backend.execute, self.job, self.temp)
        self.assertFalse(list((self.root/'moved').iterdir()))

    def test_render_geometry_color_and_readback(self):
        receipt = backend.execute(self.job, self.temp)
        info = receipt['map']['thematic']
        self.assertEqual(info['classCounts'], [3]*6)
        self.assertGreater(info['font']['glyphsChecked'], 20)
        self.assertTrue(Path(info['font']['path']).is_file())
        self.assertEqual({b['name'] for b in info['boxes']},
                         {'title', 'subtitle', 'map', 'scale', 'north', 'legend', 'crs'})
        for a, b in combinations(info['boxes'], 2):
            self.assertTrue(any(p[d] + p[k] <= q[d] for p, q in ((a, b), (b, a))
                                for d, k in [('x', 'width'), ('y', 'height')]), (a, b))
        with Image.open(self.root / self.args['output']) as image:
            self.assertEqual(image.size, (3508, 2480))
            alpha = image.getchannel('A')
            self.assertGreater(alpha.histogram()[0], 100000)
            for b in info['boxes']:
                x, y = b['x'], b['y']
                crop = image.crop((x, y, x+b['width'], y+b['height'])).convert('RGB')
                self.assertLess(crop.getextrema()[0][0], 100)
                if b['name'] == 'map':
                    self.assertGreater(dict((c, n) for n, c in crop.getcolors(100000))[(0, 128, 0)], 10000)


if __name__ == '__main__':
    unittest.main(verbosity=2)
