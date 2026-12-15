"""Version 2 discrete GeoTIFF symbolization and metric paper layout."""
import math
from pathlib import Path
import unicodedata
import re

from files import Refusal, require

QA = {'label': '质量异常', 'color': '#888888'}
INK = '#152f3a'
TEAL = '#006b68'


def printable(text, limit):
    return isinstance(text, str) and 0 < len(text) <= limit and text == text.strip() and all(
        unicodedata.category(c)[0] != 'C' and c not in '\u2028\u2029' for c in text)


def validate_style(value):
    require(type(value['schemaVersion']) is int and set(value) == {
        'schemaVersion', 'classCodes', 'upperBounds', 'classes', 'noData'
    }, 'STYLE', 'Expected a v2 style with thresholds, codes, classes and NoData')
    bounds, codes, rows = value['upperBounds'], value['classCodes'], value['classes']
    require(isinstance(bounds, list) and 1 <= len(bounds) <= 7
            and all(type(x) in (int, float) and math.isfinite(x) for x in bounds)
            and all(a < b for a, b in zip(bounds, bounds[1:])), 'STYLE', 'Use increasing finite thresholds')
    require(isinstance(codes, list) and len(codes) == len(bounds) + 1
            and all(type(x) is int and 1 <= x <= 65535 for x in codes)
            and len(set(codes)) == len(codes), 'STYLE', 'Supply one distinct positive UInt16 code per class')
    require(isinstance(rows, list) and len(rows) == len(codes), 'STYLE', 'Match the class and code counts')
    legend = rows + [value['noData']]
    for row in legend:
        require(isinstance(row, dict) and set(row) == {'label', 'color'} and printable(row['label'], 64)
                and isinstance(row['color'], str) and re.fullmatch('#[a-fA-F0-9]{6}', row['color']),
                'STYLE', 'Supply printable labels and #RRGGBB colors')
        row['color'] = row['color'].lower()
    require(all(len({row[key] for row in legend}) == len(legend) for key in ('color', 'label')),
            'STYLE', 'Use distinct class labels and colors')
    return value


def page_size(args):
    w, h, dpi = (args[k] for k in ('widthMm', 'heightMm', 'dpi'))
    require(all(type(x) is int for x in (w, h, dpi)) and 180 <= w <= 420 and 140 <= h <= 420
            and 96 <= dpi <= 300, 'LAYOUT', 'Use paper 180–420 by 140–420 mm and 96–300 dpi')
    size = tuple(round(mm * dpi / 25.4) for mm in (w, h))
    require(max(size) <= 4800 and math.prod(size) <= 16_000_000,
            'PIXEL_LIMIT', 'Reduce paper size or dpi to fit 4800 px per side and 16 million pixels')
    for field, limit in [('title', 80), ('subtitle', 100), ('unit', 24)]:
        require(field not in args or printable(args[field], limit), 'INPUT', f'Use a printable {field} up to {limit} characters')
    require(args.get('rasterMode', 'codes') in ('codes', 'values'), 'INPUT', 'Choose codes or values')
    return size


def pixels(ds):
    import numpy as np
    band = ds.GetRasterBand(1)
    values = band.ReadAsArray()
    valid = band.GetMaskBand().ReadAsArray() != 0
    require(np.isfinite(values[valid]).all(), 'RASTER', 'Mask nonfinite pixels as NoData')
    return values, valid


def classify(ds, qa, style, mode):
    import numpy as np
    values, valid = pixels(ds)
    codes = style['classCodes']
    classes = np.zeros(values.shape, dtype=np.uint8)
    if mode == 'codes':
        require(values.dtype.kind in 'iu', 'CODES', 'Use an integer code raster or select values')
        for index, code in enumerate(codes, 1):
            classes[valid & (values == code)] = index
        require(np.all(classes[valid] > 0), 'CODES', 'Unrecognized class code, check codes and NoData mask')
    else:
        classes[valid] = np.searchsorted(style['upperBounds'], values[valid].astype('float64'), side='right') + 1
    counts = np.bincount(classes.ravel(), minlength=len(codes) + 1)[1:].tolist()
    qa_pixels = 0
    if qa is not None:
        require((ds.RasterXSize, ds.RasterYSize) == (qa.RasterXSize, qa.RasterYSize)
                and ds.GetGeoTransform() == qa.GetGeoTransform()
                and ds.GetSpatialRef().IsSame(qa.GetSpatialRef()), 'QA_GRID', 'Match QA grid, transform and CRS')
        flags, active = pixels(qa)
        require(np.isin(flags[active], [0, 1]).all(), 'QA_MASK', 'Use 0, 1 or NoData for QA')
        anomalies = active & (flags == 1)
        classes[anomalies] = len(codes) + 1
        qa_pixels = int(anomalies.sum())
    require(sum(counts) + qa_pixels > 0, 'RASTER', 'No valid classes or QA pixels')
    return classes, counts, qa_pixels


def select_font(strings):
    """Use one system font face and its Unicode cmap for all text, including generated labels."""
    from fontTools.ttLib import TTFont, TTLibError, TTCollection
    from PIL import ImageFont
    needed = set(map(ord, ''.join(strings)))
    paths = [p for p in Path('/usr/share/fonts').rglob('*') if p.suffix.lower() in ('.ttc', '.ttf', '.otf')]
    paths.sort(key=lambda p: ('NotoSansCJK' not in p.name, 'CJK' not in p.name, str(p)))
    missing = needed
    for path in paths:
        indices = [0]
        if path.suffix.lower() == '.ttc':
            try:
                with TTCollection(path, lazy=True) as collection:
                    indices = list(range(len(collection.fonts)))
                    indices.sort(key=lambda i: 'CJK SC' not in collection.fonts[i]['name'].getBestFamilyName())
            except (TTLibError, OSError):
                continue
        for index in indices:
            try:
                with TTFont(path, fontNumber=index, lazy=True) as face:
                    cmap = face.getBestCmap() or {}
                    absent = {c for c in needed if cmap.get(c, '.notdef') == '.notdef'}
                    if len(absent) < len(missing):
                        missing = absent
                    if absent:
                        continue
                    font = ImageFont.truetype(str(path), 20, index=index)
                    return dict(family=font.getname()[0], path=str(path), index=index, glyphsChecked=len(needed))
            except (TTLibError, OSError, IndexError):
                # Unsupported system faces cannot supply this layout.
                continue
    points = ' '.join(f'U+{c:04X}' for c in sorted(missing)[:6])
    raise Refusal('MISSING_GLYPH', f'Install a system font covering all labels. Missing {points}')


def graticule(ds, width, height):
    """Project sampled WGS84 meridians and parallels through the frame ticks."""
    from osgeo import osr
    geo = osr.SpatialReference()
    geo.ImportFromEPSG(4326)
    geo.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    crs = ds.GetSpatialRef()
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    forward = osr.CoordinateTransformation(crs, geo)
    inverse = osr.CoordinateTransformation(geo, crs)
    x0, dx, _, y0, _, dy = ds.GetGeoTransform()
    ew, ns = dx * ds.RasterXSize, dy * ds.RasterYSize
    corners = [forward.TransformPoint(x0 + i * ew, y0 + j * ns)[:2] for i in (0, 1) for j in (0, 1)]
    for axis in range(2):
        varying = [point[1 - axis] for point in corners]
        low, high = min(varying), max(varying)
        for tick in (0.2, 0.5, 0.8):
            value = forward.TransformPoint(x0 + (0 if axis else tick) * ew, y0 + (tick if axis else 1) * ns)[axis]
            suffix = ('SN' if axis else 'WE')[value >= 0]
            line = []
            for i in range(33):
                v = low + (high - low) * i / 32
                x, y, _ = inverse.TransformPoint(*((v, value) if axis else (value, v)))
                line.append(((x - x0) / ew * width, (y - y0) / ns * height))
            yield axis, tick, f'{abs(value):.4f}°{suffix}', line


def draw_page(ds, qa, crs, args, style, size, png):
    from PIL import Image, ImageDraw, ImageFont, ImageColor
    w, h = size
    dpi = args['dpi']
    mode = args.get('rasterMode', 'codes')
    x0, dx, rx, y0, ry, dy = ds.GetGeoTransform()
    require(all(map(math.isfinite, (x0, dx, y0, dy))) and dx > 0 > dy and rx == ry == 0,
            'RASTER', 'Use a north-up raster with an unrotated metre grid')
    legend = style['classes'] + [style['noData']]
    if qa is not None:
        require(all(row['color'] != QA['color'] and row['label'] != QA['label'] for row in legend),
                'STYLE', 'Reserve #888888 and 质量异常 for the QA mask')
        legend.append(QA)
    indices, counts, qa_pixels = classify(ds, qa, style, mode)
    # Zero is transparent so a white class remains distinguishable from NoData.
    raster = Image.fromarray(indices)
    palette = ['#ffffff', *[row['color'] for row in style['classes']], QA['color']]
    raster.putpalette([channel for color in palette for channel in ImageColor.getrgb(color)])
    legend[len(counts)] = dict(style['noData'], color='#ffffff')
    page = Image.new('RGBA', size, 'white')
    draw = ImageDraw.Draw(page)
    boxes, labels = [], []

    def panel(name, x, y, width, height):
        box = round(w*x), round(h*y), round(w*width), round(h*height)
        boxes.append(dict(zip(('name', 'x', 'y', 'width', 'height'), (name, *box))))
        return box

    def label(value, box, points, color=INK, align='center'):
        if value:
            labels.append((value, box, points, color, align))

    title = args['title']
    unit, subtitle = args.get('unit', ''), args.get('subtitle', '')
    heading = '图例' + (f'  ({unit})' if unit else '')
    label(title, panel('title', .035, .025, .93, .074), 24)
    label(subtitle, panel('subtitle', .035, .11, .93, .04), 11, TEAL)
    draw.line((.035*w, .17*h, .965*w, .17*h), TEAL, max(1, dpi//90))
    x, y, mw, mh = panel('map', .025, .19, .635, .665)
    metres = ds.RasterXSize * dx, -ds.RasterYSize * dy
    ratio = min(mw * .84 / metres[0], mh * .92 / metres[1])
    rw, rh = (round(d * ratio) for d in metres)
    require(min(rw, rh) >= min(mw, mh) * .35, 'LAYOUT', 'Choose paper closer to the raster aspect ratio')
    left, top = x + int((mw * 1.14 - rw) / 2), y + int((mh * .92 - rh) / 2)
    resized = raster.resize((rw, rh), Image.Resampling.NEAREST)
    resized.info['transparency'] = 0
    frame = resized.convert('RGBA')
    lines = Image.new('RGBA', frame.size)
    grid = ImageDraw.Draw(lines)
    for axis, tick, text, line in graticule(ds, rw, rh):
        grid.line(line, (34, 69, 83, 62), max(1, dpi // 140))
        box = ((left - .14*mw, top + (tick-.05)*rh, .13*mw, .1*rh) if axis else
               (left + (tick-.14)*rw, top + rh + .01*mh, .28*rw, .065*mh))
        label(text, box, 8)
    frame.alpha_composite(lines)
    page.paste(frame, (left, top))
    draw.rectangle((left, top, left+rw-1, top+rh-1), outline=INK, width=max(1, dpi//130))

    x, y, lw, lh = panel('legend', .685, .21, .28, .63)
    label(heading, (x, y, lw, lh*.1), 15, TEAL, 'left')
    step = lh*.86 / len(legend)
    chip = min(step*.58, lw*.105)
    for i, row in enumerate(legend):
        center = y + lh*.14 + (i+.5)*step
        draw.rectangle((x, center-chip/2, x+chip, center+chip/2), row['color'], INK, max(1, dpi//160))
        label(row['label'], (x+.15*lw, center-.43*step, .85*lw, step*.86), 11, INK, 'left')

    x, y, sw, sh = panel('scale', .035, .88, .36, .095)
    x += .05*sw
    sw *= .95
    target = sw * .4 / ratio
    power = 10 ** math.floor(math.log10(target))
    segment = next(k * power for k in (5, 2, 1) if k * power <= target)
    scale_unit, amount = ('km', segment / 1000) if segment >= 1000 else ('m', segment)
    length = segment * ratio
    draw.rectangle((x, y, x+2*length, y+.23*sh), 'white', INK, max(1, dpi//120))
    draw.rectangle((x, y, x+length, y+.23*sh), INK)
    label('0', (x-.05*sw, y+.32*sh, .1*sw, .6*sh), 10)
    label(f'{amount*2:g} {scale_unit}', (x+2*length-.18*sw, y+.32*sh, .36*sw, .6*sh), 10)
    label(crs, panel('crs', .42, .89, .36, .06), 10)
    x, y, nw, nh = panel('north', .84, .865, .1, .12)
    label('N', (x, y, nw, .32*nh), 11)
    mid, half = x + nw/2, min(.32*nw, .24*nh)
    draw.polygon([(mid, y+.37*nh), (mid+half, y+nh-1), (mid, y+.8*nh), (mid-half, y+nh-1)], INK)

    font = select_font(row[0] for row in labels)
    for text, (x, y, width, height), pt, color, align in labels:
        px = round(pt * dpi / 72)
        while px >= math.ceil(5*dpi/72):
            face = ImageFont.truetype(font['path'], px, index=font['index'])
            if Path(font['path']).name == 'NotoSansCJK-VF.ttc':
                face.set_variation_by_axes([650 if pt >= 15 else 450])
            a, b, right, bottom = face.getbbox(text)
            tw, th = right - a, bottom - b
            if tw <= width and th <= height:
                offset = (width-tw)/2 if align == 'center' else 0
                draw.text((round(x+offset-a), round(y+(height-th)/2-b)), text, color, font=face)
                break
            px = min(px-1, int(px*min(width/tw, height/th)))
        else:
            raise Refusal('LAYOUT', 'Shorten the text or enlarge the page to fit at least 5 pt')
    page.save(png, dpi=(dpi, dpi))
    return dict(crs=crs, width=w, height=h, title=title, legendTitle=heading, legend=legend,
                overlay=qa is not None, scale=dict(unit=scale_unit, unitsPerSegment=amount, segments=2),
                thematic=dict(layoutVersion=2, rasterMode=mode, dpi=dpi, widthMm=args['widthMm'],
                              heightMm=args['heightMm'], subtitle=subtitle, unit=unit, font=font, boxes=boxes,
                              classCounts=counts, qaPixels=qa_pixels))
