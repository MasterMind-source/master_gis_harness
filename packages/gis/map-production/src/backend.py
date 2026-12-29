"""Produce a bounded thematic map from a raster and optional overlay."""
from contextlib import ExitStack
import hashlib, json, math, os, re, resource, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, identity, parent, png_leaf, publish, relative, require, workspace
from runtime import deny_network
from thematic import printable

TOOL = 'map.produce'
WIDTH, HEIGHT = 1260, 840
FIXED_TEXT = {'en': ('Raster classes', 'Fixed thematic map production'), 'zh-CN': ('栅格分类', '专题制图')}
CJK_FAMILIES = ['Noto Sans CJK SC', 'Source Han Sans SC', 'WenQuanYi Zen Hei', 'Droid Sans Fallback']


class ExportRefusal(Exception):
    """A closed diagnostic from the fixed thematic renderer."""

    def __init__(self, diagnostic):
        self.diagnostic = diagnostic


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'STYLE', 'Duplicate JSON member')
    return result


def nonfinite(_value):
    raise Refusal('STYLE', 'JSON contains a nonfinite constant')


def fixed_text(value, limit):
    """Accept bounded, single-line text without QGIS layout expressions."""
    return printable(value, limit) and '[%' not in value


def read_style(snapshot):
    try:
        with snapshot.destination.open('r', encoding='utf-8') as stream:
            value = json.load(stream, object_pairs_hook=unique_object, parse_constant=nonfinite)
    except (ValueError, RecursionError) as error:
        raise Refusal('STYLE', 'Expected a bounded style JSON object') from error
    if isinstance(value, dict) and value.get('schemaVersion') == 2:
        from thematic import validate_style
        return validate_style(value)
    locale = value.pop('locale', 'en') if isinstance(value, dict) else 'en'
    require(isinstance(locale, str) and locale in FIXED_TEXT, 'STYLE', 'Use en or zh-CN as the legend locale')
    if isinstance(value, dict) and set(value) == {'schemaVersion', 'upperBounds', 'classes', 'noData'}:
        classes = value['classes']
        require(isinstance(classes, list) and 2 <= len(classes) <= 4
                and all(isinstance(row, dict) and set(row) == {'label', 'color'} for row in classes),
                'STYLE', 'Use two to four style classes with a label and color each')
        value = {'schemaVersion': value['schemaVersion'], 'breaks': value['upperBounds'],
                 'labels': [row['label'] for row in classes], 'colors': [row['color'] for row in classes],
                 'noData': value['noData']}
    require(isinstance(value, dict) and set(value) == {'schemaVersion', 'breaks', 'labels', 'colors', 'noData'},
            'STYLE', 'Use a schemaVersion 1 map style with class bounds, labels, colors and NoData')
    require(type(value['schemaVersion']) is int and value['schemaVersion'] == 1, 'STYLE', 'Unsupported style schema version')
    breaks, labels, colors = value['breaks'], value['labels'], value['colors']
    require(isinstance(breaks, list) and 1 <= len(breaks) <= 4
            and all(type(v) in (int, float) and math.isfinite(v) for v in breaks)
            and all(a < b for a, b in zip(breaks, breaks[1:])), 'STYLE', 'Breaks must be finite and increasing')
    require(isinstance(labels, list) and len(labels) == len(breaks) + 1
            and all(fixed_text(v, 40) for v in labels),
            'STYLE', 'Supply one more legend label than breaks, each with up to 40 printable characters and no expressions')
    require(isinstance(colors, list) and len(colors) == len(labels)
            and all(isinstance(v, str) and re.fullmatch(r'#[0-9a-fA-F]{6}', v) for v in colors),
            'STYLE', 'Colors must be #RRGGBB values')
    no_data = value['noData']
    require(isinstance(no_data, dict) and set(no_data) == {'label', 'color'}
            and fixed_text(no_data['label'], 40) and isinstance(no_data['color'], str)
            and re.fullmatch(r'#[0-9a-fA-F]{6}', no_data['color']),
            'STYLE', 'Use a NoData label with up to 40 printable characters and no expressions, plus a #RRGGBB color')
    require(len({c.lower() for c in colors + [no_data['color']]}) == len(colors) + 1,
            'STYLE', 'Legend colors must be unique')
    return {'schemaVersion': 1, 'locale': locale, 'breaks': list(breaks), 'labels': list(labels),
            'colors': [c.lower() for c in colors], 'noData': {'label': no_data['label'], 'color': no_data['color'].lower()}}


def verify_raster(path, thematic=False):
    from osgeo import gdal
    gdal.UseExceptions()
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(ds is not None and ds.GetFileList() == [str(path)] and ds.RasterCount == 1,
            'DRIVER', 'Expected a self-contained single-band GeoTIFF')
    require(ds.RasterXSize >= 2 and ds.RasterYSize >= 2 and ds.RasterXSize * ds.RasterYSize <= (8_000_000 if thematic else 4_000_000),
            'RASTER', 'Raster dimensions are outside the supported domain')
    srs = ds.GetSpatialRef()
    require(srs is not None and srs.IsProjected() and srs.GetAuthorityName(None) == 'EPSG'
            and srs.GetLinearUnits() == 1, 'CRS', 'Use a projected metre CRS with an EPSG code')
    code = srs.GetAuthorityCode(None)
    require(code and code != '3857', 'CRS', 'Use a local projected EPSG CRS')
    band = ds.GetRasterBand(1)
    require(band.DataType in (gdal.GDT_Byte, gdal.GDT_Int16, gdal.GDT_UInt16, gdal.GDT_Int32, gdal.GDT_Float32, gdal.GDT_Float64),
            'RASTER', 'Unsupported raster data type')
    require(band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_PER_DATASET, gdal.GMF_NODATA),
            'RASTER', 'Unsupported raster mask')
    return f'EPSG:{code}', ds


def verify_overlay(path, layer_name, crs_authid):
    from osgeo import gdal, ogr
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'], sibling_files=[])
    require(ds is not None and ds.GetFileList() == [str(path)], 'DRIVER', 'Expected a self-contained GeoPackage')
    layer = ds.GetLayerByName(layer_name)
    require(layer is not None and layer.GetFeatureCount() > 0, 'OVERLAY', 'Overlay layer is missing or empty')
    srs = layer.GetSpatialRef()
    require(srs is not None and srs.IsSame(srs), 'OVERLAY', 'Overlay CRS is unavailable')
    require(layer.GetGeomType() in (ogr.wkbPolygon, ogr.wkbMultiPolygon, ogr.wkbLineString, ogr.wkbMultiLineString,
                                    ogr.wkbPoint, ogr.wkbMultiPoint), 'OVERLAY', 'Unsupported overlay geometry')
    require(srs.GetAuthorityCode(None) and f'EPSG:{srs.GetAuthorityCode(None)}' == crs_authid,
            'CRS', 'Overlay CRS differs from raster CRS')


def use_covering_font(text_format, strings):
    """Use Qt font fallback and reject text that would export with missing glyphs."""
    from qgis.PyQt.QtGui import QTextLayout

    if all(text.isascii() for text in strings):
        return
    font = text_format.font()
    font.setFamilies([font.family(), *CJK_FAMILIES])
    for text in strings:
        line = QTextLayout(text, font)
        line.beginLayout()
        line.createLine()
        line.endLayout()
        require(all(0 not in run.glyphIndexes() for run in line.glyphRuns()),
                'MISSING_GLYPH', 'Install a system font covering the map title and legend')
    text_format.setFont(font)
    text_format.setFamilies(font.families())


def render(raster_path, overlay_path, overlay_name, style, title, png_path):
    from qgis.PyQt.QtCore import QSize
    from qgis.PyQt.QtGui import QFont, QColor
    from qgis.core import (Qgis, QgsColorRampShader, QgsFillSymbol, QgsLayoutExporter, QgsLayoutItemLabel, QgsLayoutItemLegend,
                           QgsLayoutItemMap, QgsLayoutItemScaleBar, QgsLayoutPoint, QgsLayoutSize, QgsLegendRenderer,
                           QgsLegendStyle, QgsMapLayerLegendUtils, QgsPrintLayout, QgsProject, QgsRasterLayer, QgsRasterShader,
                           QgsRasterSymbolLegendNode,
                           QgsRectangle, QgsSingleBandPseudoColorRenderer, QgsVectorLayer)
    raster = QgsRasterLayer(str(raster_path), 'Raster', 'gdal')
    require(raster.isValid() and raster.crs().authid().startswith('EPSG:'), 'RASTER', 'QGIS could not open the raster')
    provider = raster.dataProvider()
    stats = provider.bandStatistics(1)
    minimum, maximum = float(stats.minimumValue), float(stats.maximumValue)
    require(math.isfinite(minimum) and math.isfinite(maximum) and minimum <= maximum, 'RASTER', 'Raster has no finite values')
    bounds = [*style['breaks'], math.inf]
    items = [QgsColorRampShader.ColorRampItem(float(value), QColor(color), label)
             for value, color, label in zip(bounds, style['colors'], style['labels'])]
    shader = QgsColorRampShader()
    shader.setColorRampType(QgsColorRampShader.Discrete)
    shader.setColorRampItemList(items)
    raster_shader = QgsRasterShader(); raster_shader.setRasterShaderFunction(shader)
    renderer = QgsSingleBandPseudoColorRenderer(provider, 1, raster_shader)
    renderer.setNodataColor(QColor(style['noData']['color']))
    raster.setRenderer(renderer)

    overlay = None
    if overlay_path is not None:
        overlay = QgsVectorLayer(f'{overlay_path}|layername={overlay_name}', 'Overlay', 'ogr')
        require(overlay.isValid() and overlay.crs().authid() == raster.crs().authid(), 'OVERLAY', 'QGIS could not load the overlay')
        if overlay.geometryType() == Qgis.GeometryType.Polygon:
            overlay.renderer().setSymbol(QgsFillSymbol.createSimple(
                {'style': 'no', 'outline_color': '#243644', 'outline_width': '0.35'}))
    project = QgsProject()
    project.setCrs(raster.crs())
    project.setEllipsoid('NONE')
    project.setFileName(str(Path(png_path).with_suffix('.qgz')))
    project.addMapLayer(raster)
    if overlay is not None:
        project.addMapLayer(overlay)
    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    page_width = 210
    layout.pageCollection().pages()[0].setPageSize(QgsLayoutSize(page_width, 140))

    def label(text, y, size, bold=False):
        item = QgsLayoutItemLabel(layout)
        item.setText(text)
        text_format = item.textFormat()
        text_format.setFont(QFont('DejaVu Sans', size, QFont.Bold if bold else QFont.Normal))
        text_format.setSize(size)
        use_covering_font(text_format, [text])
        item.setTextFormat(text_format)
        layout.addLayoutItem(item)
        available_width = page_width - 16
        while item.sizeForText().width() > available_width:
            size -= 1
            require(size >= 5, 'LAYOUT', 'Shorten the fixed-layout title to fit on the page')
            text_format.setSize(size)
            item.setTextFormat(text_format)
        item.adjustSizeToText()
        item.attemptMove(QgsLayoutPoint(8, y))

    label(title, 5, 22, True)
    label(f'CRS: {raster.crs().authid()}', 17, 11)
    legend_title, footer = FIXED_TEXT[style['locale']]
    label(footer, 129, 10)
    item = QgsLayoutItemMap(layout)
    layout.addLayoutItem(item)
    item.attemptMove(QgsLayoutPoint(8, 27)); item.attemptResize(QgsLayoutSize(137, 90)); item.setCrs(raster.crs())
    item.setLayers([layer for layer in (overlay, raster) if layer is not None]); item.setKeepLayerSet(True); item.setFrameEnabled(True)
    extent = QgsRectangle(raster.extent()); require(extent.width() > 0 and extent.height() > 0, 'RASTER', 'Raster extent is empty')
    extent.scale(1.08); item.zoomToExtent(extent)
    legend = QgsLayoutItemLegend(layout); layout.addLayoutItem(legend); legend.setTitle(legend_title); legend.setLinkedMap(item)
    legend.setAutoUpdateModel(False); legend.model().rootGroup().removeAllChildren()
    model = legend.model()
    node = model.rootGroup().addLayer(raster)
    QgsLegendRenderer.setNodeLegendStyle(node, QgsLegendStyle.Hidden)
    nodes = model.layerOriginalLegendNodes(node)
    classes = [i for i, item in enumerate(nodes) if isinstance(item, QgsRasterSymbolLegendNode)]
    require(len(classes) == len(style['labels']), 'LAYOUT', 'Raster legend does not contain the requested classes')
    QgsMapLayerLegendUtils.setLegendNodeOrder(node, classes)
    model.refreshLayerLegend(node)
    legend_style = legend.style(Qgis.LegendComponent.SymbolLabel)
    legend_format = legend_style.textFormat()
    use_covering_font(legend_format, style['labels'] + [style['noData']['label']])
    legend_style.setTextFormat(legend_format)
    legend.setStyle(Qgis.LegendComponent.SymbolLabel, legend_style)
    title_style = legend.style(Qgis.LegendComponent.Title)
    title_format = title_style.textFormat()
    use_covering_font(title_format, [legend_title])
    title_style.setTextFormat(title_format)
    legend.setStyle(Qgis.LegendComponent.Title, title_style)
    legend.attemptMove(QgsLayoutPoint(152, 27)); legend.attemptResize(QgsLayoutSize(50, 82)); legend.adjustBoxSize()
    scale = QgsLayoutItemScaleBar(layout); layout.addLayoutItem(scale); scale.setStyle('Single Box'); scale.setLinkedMap(item)
    target = item.extent().width() / 10; require(math.isfinite(target) and target > 0, 'LAYOUT', 'Cannot fit a metric scale bar')
    exponent = math.floor(math.log10(target)); decade = 10.0 ** exponent; segment_m = next(v * decade for v in (5, 2, 1) if target >= v * decade)
    unit = 'km' if segment_m >= 1000 else 'm'; scale.setUnits(Qgis.DistanceUnit.Kilometers if unit == 'km' else Qgis.DistanceUnit.Meters)
    scale.setUnitsPerSegment(segment_m / 1000 if unit == 'km' else segment_m); scale.setUnitLabel(unit); scale.setNumberOfSegments(2); scale.setNumberOfSegmentsLeft(0)
    scale.setHeight(2.5); scale.setFont(QFont('DejaVu Sans', 10)); scale.attemptMove(QgsLayoutPoint(8, 119)); scale.refresh()
    scale_width = scale.sizeWithUnits().width()
    if math.isfinite(scale_width) and scale_width >= 137:
        raise ExportRefusal(dict(code='LAYOUT_OVERFLOW', phase='layout', reason='SCALE_BAR_OVERFLOW',
                                 actualMm=min(1_000_000, math.ceil(scale_width)), availableMm=137))
    require(2 < scale_width < 137, 'LAYOUT', 'Metric scale bar does not fit')
    settings = QgsLayoutExporter.ImageExportSettings(); settings.imageSize = QSize(WIDTH, HEIGHT); settings.generateWorldFile = False; settings.exportMetadata = False
    status = QgsLayoutExporter(layout).exportToImage(str(png_path), settings)
    if status != QgsLayoutExporter.Success:
        names = ('Canceled', 'MemoryError', 'FileError', 'PrintError', 'SvgLayerError', 'IteratorError')
        actual = next((name for name in names if status == getattr(QgsLayoutExporter, name)), 'Unknown')
        raise ExportRefusal(dict(code='EXPORT_FAILED', phase='export', reason='EXPORT_RESULT',
                                 fieldRole='output', expected='Success', actual=actual))
    return {'crs': raster.crs().authid(), 'width': WIDTH, 'height': HEIGHT, 'title': title, 'legendTitle': legend_title,
            'legend': [{'label': label, 'color': color} for label, color in zip(style['labels'] + [style['noData']['label']], style['colors'] + [style['noData']['color']])],
            'overlay': overlay is not None, 'scale': {'unit': unit, 'unitsPerSegment': scale.unitsPerSegment(), 'segments': 2}}


def readback(path, layout):
    from qgis.PyQt.QtGui import QImage
    image = QImage(str(path))
    require(not image.isNull() and (image.width(), image.height()) == (layout['width'], layout['height']),
            'QC_FAILED', 'PNG dimensions differ from the requested layout')
    return path.read_bytes()


def execute(job, temp):
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL, 'INPUT', 'Unexpected map-production tool')
    version = args.get('layoutVersion', 1)
    require(type(version) is int and version in (1, 2), 'INPUT', 'Unsupported layout version')
    required = {'raster', 'style', 'title', 'output'}
    optional = {'layoutVersion', 'overlay', 'overlayLayer'}
    if version == 2:
        required.update({'widthMm', 'heightMm', 'dpi'})
        optional = {'layoutVersion', 'subtitle', 'unit', 'rasterMode', 'qaRaster'}
    require(required <= set(args) <= required | optional, 'INPUT', 'Unexpected or missing layout parameters')
    if version == 1:
        require(fixed_text(args['title'], 80), 'INPUT', 'Use a printable title up to 80 characters without expressions')
        require(('overlay' in args) == ('overlayLayer' in args), 'OVERLAY', 'Supply overlay and overlayLayer together')
        if 'overlayLayer' in args:
            layer_name = args['overlayLayer']
            require(isinstance(layer_name, str) and layer_name.isascii() and layer_name.isprintable()
                    and layer_name.strip() and '|' not in layer_name,
                    'OVERLAY', 'Use a printable ASCII overlay layer name without a vertical bar')
        output = png_leaf(args['output'])
    else:
        try:
            from thematic import page_size, draw_page
            import numpy, PIL.ImageFont, fontTools.ttLib
        except ImportError as error:
            raise Refusal('BACKEND_UNAVAILABLE', 'Install NumPy, Pillow and fontTools for v2 layouts') from error
        size = page_size(args)
        output = relative(args['output'], '.png')
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        directory, leaf = parent(root, output, stack)
        inputs = []

        def snapshot(key, suffix):
            path = relative(args[key], suffix)
            require(path not in [entry.path for entry in inputs], 'INPUT', 'Use separate input files')
            limit = limits['maxFileBytes']
            if key == 'style' and version == 2:
                limit = min(limit, 65536)
            entry = Snapshot(root, path, temp / (key + suffix), limit)
            inputs.append(entry)
            return entry

        raster = snapshot('raster', '.tif')
        style = read_style(snapshot('style', '.json'))
        require(style['schemaVersion'] == version, 'STYLE', 'Match layoutVersion to the style schemaVersion')
        crs, dataset = verify_raster(raster.destination, version == 2)
        dimensions = (dataset.RasterXSize, dataset.RasterYSize)
        png = temp / 'map.png'
        if version == 2:
            qa = verify_raster(snapshot('qaRaster', '.tif').destination, True)[1] if 'qaRaster' in args else None
            layout = draw_page(dataset, qa, crs, args, style, size, png)
        else:
            overlay = snapshot('overlay', '.gpkg') if 'overlay' in args else None
            if overlay:
                verify_overlay(overlay.destination, args['overlayLayer'], crs)
            layout = render(raster.destination, str(overlay.destination) if overlay else None,
                            args.get('overlayLayer'), style, args['title'], png)
        budget = limits['maxOutputBytes']
        require(0 < png.stat().st_size <= budget, 'OUTPUT_SIZE', 'PNG exceeds maxOutputBytes')
        content = readback(png, layout)
        sha = hashlib.sha256(content).hexdigest()
        actual = workspace(job['root'], job['trustedRoots'], stack)
        require(os.path.samestat(os.fstat(root), os.fstat(actual)), 'OUTPUT_CHANGED', 'Workspace moved during rendering')
        for entry in inputs:
            entry.verify(actual)
        receipt = {'success': True, 'tool': TOOL, **job['context'], 'backend': {'name': 'PyQGIS', 'version': job['qgisVersion']},
                'inputs': [entry.receipt for entry in inputs],
                'output': {'path': output, 'sha256': sha, 'sizeBytes': len(content), 'mediaType': 'image/png'},
                'qc': {'status': 'PASSED', 'readbackPassed': True, 'sourceMatch': True, 'rasterDimensions': list(dimensions)},
                'map': layout, 'execution': {'state': 'completed'}}
        require(len(content) <= budget and len(serialize(receipt)) <= budget,
                'OUTPUT_SIZE', 'PNG or serialized receipt exceeds maxOutputBytes')

        def checked_parent():
            location = workspace(job['root'], job['trustedRoots'], stack)
            current, _ = parent(location, output, stack)
            require(os.path.samestat(os.fstat(directory), os.fstat(current)), 'OUTPUT_CHANGED', 'Output directory moved')
            return current

        expected = publish(directory, leaf, content, sha, checked_parent)
        require(identity(os.stat(leaf, dir_fd=checked_parent(), follow_symlinks=False)) == expected, 'OUTPUT_CHANGED', 'Published PNG changed')
        return receipt


def serialize(receipt):
    return (json.dumps(receipt, ensure_ascii=True, allow_nan=False, separators=(',', ':')) + '\n').encode('ascii')


def run(job):
    limits = job['limits']
    try:
        from qgis.core import Qgis, QgsApplication
        from osgeo import gdal
    except (ImportError, OSError, RuntimeError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configure system Python with PyQGIS, GDAL and libseccomp') from error
    require(Qgis.QGIS_VERSION == job['qgisVersion'], 'VERSION', 'System PyQGIS version differs from configured version')
    for key, value in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_NUM_THREADS': '1', 'OGR_SQLITE_LOAD_EXTENSIONS': '', 'PROJ_NETWORK': 'OFF'}.items():
        gdal.SetConfigOption(key, value)
    temp = Path.cwd()
    QgsApplication.setPrefixPath(job['qgisPrefix'], True)
    app = QgsApplication([], False, str(temp / 'qgis'))
    app.setMaxThreads(1)
    app.initQgis()
    deny_network()
    try:
        pages = int(Path('/proc/self/statm').read_text().split()[0])
        baseline = pages * os.sysconf('SC_PAGE_SIZE')
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = baseline + limits['memoryBytes']
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxFileBytes'], limits['maxOutputBytes']),) * 2)
        return worker_reply(execute, job, temp)
    finally:
        app.exitQgis()


def worker_reply(execute_request, *args):
    try:
        return execute_request(*args)
    except ExportRefusal as error: return {'success': False, 'error': error.diagnostic}
    except Refusal as error: return {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError): return {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Worker resource limit exceeded'}
    except FileNotFoundError: return {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or its directory is missing'}
    except (OSError, ValueError, RuntimeError):
        return {'success': False, 'code': 'MAP_FAILED', 'message': 'Map production failed; inspect the destination before retrying'}


def read_job():
    require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
    with open(sys.argv[2], 'rb') as stream: data = stream.read(65537)
    require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
    return run(json.loads(data))


def main():
    reply = worker_reply(read_job)
    if 'error' in reply:
        # The sandbox consumes this failure before the legacy receipt parser runs.
        sys.stdout.buffer.write(serialize({'error': reply['error']}))
        return 1
    sys.stdout.buffer.write(serialize(reply))
    return 0


if __name__ == '__main__': sys.exit(main())
