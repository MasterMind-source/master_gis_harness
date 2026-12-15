"""Prepare read-only scene fixtures and verify packed map outputs in a separate workspace."""
from itertools import combinations
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal
from PIL import Image, ImageColor

gdal.UseExceptions()
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n')


def write_grid(ds, path, data):
    with gdal.GetDriverByName('GTiff').Create(str(path), ds.RasterXSize, ds.RasterYSize, 1,
                                             gdal.GDT_UInt16) as out:
        out.SetGeoTransform(ds.GetGeoTransform())
        out.SetSpatialRef(ds.GetSpatialRef())
        band = out.GetRasterBand(1)
        band.SetNoDataValue(0)
        band.WriteArray(data)
    with gdal.Open(str(path)) as copy:
        np.testing.assert_array_equal(copy.ReadAsArray(), data)


def sample(root, name, ds, values, valid, bounds, colors, title, subtitle, unit, missing, qa=None):
    code = np.zeros(valid.shape, dtype=np.uint16)
    rows, counts = [], []
    area = abs(ds.GetGeoTransform()[1] * ds.GetGeoTransform()[5]) / 1e6
    total = int(valid.sum())
    edges = [-np.inf, *bounds, np.inf]
    for i, color in enumerate(colors):
        a, b = edges[i:i+2]
        cells = valid & (values >= a) & (values < b)
        code[cells] = i + 1
        count = int(cells.sum())
        counts.append(count)
        interval = f'<{b:.2f}' if i == 0 else f'≥{a:.2f}' if b == np.inf else f'[{a:.2f}, {b:.2f})'
        rows.append(dict(label=f'{interval}  {area*count:.2f} km²  {count/total:.1%}', color=color))
    assert sum(counts) == total and min(counts) > 0
    style = dict(schemaVersion=2, classes=rows, upperBounds=bounds, noData=dict(label=missing, color='#ffffff'),
                 output=name+'.json')
    request = dict(layoutVersion=2, widthMm=297, heightMm=210, dpi=300, rasterMode='codes', title=title,
                   subtitle=subtitle, unit=unit, style=style['output'], raster=name+'.tif', output=f'输出/{name}.png')
    write_grid(ds, root/request['raster'], code)
    if qa is not None:
        request['qaRaster'] = 'qa.tif'
        write_grid(ds, root/'qa.tif', qa.astype(np.uint16))
    return dict(style=style, map=request, counts=counts, qaPixels=int(qa.sum()) if qa is not None else 0)


def bands(dataset):
    return [dataset.GetRasterBand(i).ReadAsArray().astype(float) for i in (3, 4)]


def prepare(root, scenes, mask, model):
    root.mkdir()
    early = scenes/'oct_07_2002.tif'
    late = scenes/'aug_25_2007.tif'
    taihu = scenes/'hj1b_ccd1_20091006_reflectance.tif'
    save(root/'inputs.json', {str(p): digest(p) for p in (early, late, taihu, mask, model)})
    with gdal.Open(str(early)) as before, gdal.Open(str(late)) as after:
        assert before.GetGeoTransform() == after.GetGeoTransform()
        assert before.GetSpatialRef().IsSame(after.GetSpatialRef())
        red, nir = bands(before)
        r, n = bands(after)
        r *= np.median(red)/np.median(r)
        n *= np.median(nir)/np.median(n)
        ndvi = (nir-red)/(nir+red)
        delta = (n-r)/(n+r) - ndvi
        forest = sample(root, 'ndvi', before, delta, ndvi >= .35, [-.25, -.1, 0, .1, .25],
                        ['#9d2a34', '#db6945', '#f4bc79', '#b7dfbd', '#48a589', '#066056'],
                        '森林健康变化专题图', '科罗拉多州北部    2002 年 10 月至 2007 年 8 月    林冠指数变化',
                        'ΔNDVI', '非林区')
    with gdal.Open(str(taihu)) as scene, gdal.Open(str(mask)) as water:
        assert scene.GetGeoTransform() == water.GetGeoTransform()
        assert scene.GetSpatialRef().IsSame(water.GetSpatialRef())
        red, nir = bands(scene)
        lake = water.ReadAsArray() == 1
        valid = lake & (red > 0) & (nir >= 0)
        b, a = [row['estimate'] for row in json.loads(model.read_text())['coefficients']]
        chla = np.zeros(lake.shape, dtype=np.float32)
        chla[valid] = a * (nir[valid] / red[valid]) + b
        quality = lake & ~valid
        assert int(quality.sum()) == 7098
        algae = sample(root, 'taihu', scene, chla, valid, [.04, .05, .06, .08],
                       ['#a9d9ee', '#3894ba', '#138773', '#eaa333', '#a03746'],
                       '太湖地区叶绿素 a 浓度遥感反演分布图', '2009 年 10 月 6 日    环境一号 B 星    灰色标示异常像元',
                       'mg/L', '湖外及岛屿', quality)
    save(root/'requests.json', [forest, algae])


def check(root, report):
    for path, expected in json.loads((root/'inputs.json').read_text()).items():
        assert digest(Path(path)) == expected
    results = {}
    for call in json.loads(report.read_text())['calls']:
        args = call['args']
        if args.get('dpi') != 300 or call['reply']['isError']:
            continue
        png = root / args['output']
        receipt = call['reply']['value']
        layout = receipt['map']
        meta = layout['thematic']
        assert digest(png) == receipt['output']['sha256']
        for entry in receipt['inputs']:
            assert digest(root / entry['path']) == entry['sha256']
        regions = {}
        with Image.open(png) as img:
            assert img.size == (3508, 2480) == (layout['width'], layout['height'])
            assert all(abs(dpi-300) < .01 for dpi in img.info['dpi'])
            for panel in meta['boxes']:
                x, y, w, h = (panel[k] for k in ('x', 'y', 'width', 'height'))
                assert 0 <= x < x+w <= img.width and 0 <= y < y+h <= img.height
                regions[panel['name']] = (x, y, x+w, y+h)
            for a, b in combinations(regions.values(), 2):
                assert a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1]
            ink = {key: int((np.array(img.crop(box).convert('L')) < 175).sum()) for key, box in regions.items()}
            assert min(ink.values()) > 100
            histogram = {rgb: n for n, rgb in img.crop(regions['map']).convert('RGB').getcolors(1 << 20)}
            colors = {row['color']: histogram[ImageColor.getrgb(row['color'])] for row in layout['legend']}
            assert min(colors.values()) > 100
            results[png.name] = dict(pngSha256=digest(png), sizeBytes=png.stat().st_size, dimensions=img.size,
                                     readbackDpi=img.info['dpi'], nonOverlapping=True, panelInkPixels=ink,
                                     mapPixelsByColor=colors, fontSha256=digest(Path(meta['font']['path'])), **meta)
        save(root/(png.stem+'.receipt.json'), receipt)
    assert set(results) == {'ndvi.png', 'taihu.png'}
    save(root/'readback.json', results)


if __name__ == '__main__':
    {'prepare': prepare, 'check': check}[sys.argv[1]](*map(Path, sys.argv[2:]))
