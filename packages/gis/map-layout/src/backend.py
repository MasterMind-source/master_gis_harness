"""Render a fixed PyQGIS print layout from private local input snapshots."""

from contextlib import ExitStack
import bisect
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, identity, png_leaf, publish, relative, require, verify_gpkg, workspace
from runtime import deny_network


TOOL = 'map.export_layout'
TITLE = 'Zonal mean'
LEGEND_TITLE = 'Mean value'
BASELINE_STYLE = {'schemaVersion': 1, 'upperBounds': [1.5, 2.5],
                  'classes': [{'label': '<= 1.5', 'color': '#2a9d8f'},
                              {'label': '> 1.5 to 2.5', 'color': '#f4a261'},
                              {'label': '> 2.5', 'color': '#984973'}],
                  'noData': {'label': 'NoData', 'color': '#a6a6a6'}}
WIDTH, HEIGHT = 1260, 840
REPORT_LIMIT = 8 << 20  # Maximum artifact size of the upstream statistics tool.


class ExportRefusal(Exception):
    """A closed diagnostic from the fixed layout renderer."""

    def __init__(self, diagnostic):
        self.diagnostic = diagnostic


def layout_overflow(reason, actual, available):
    return ExportRefusal(dict(code='LAYOUT_OVERFLOW', phase='layout', reason=reason,
                              actualMm=min(1_000_000, math.ceil(actual)),
                              availableMm=math.floor(available)))


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'STATISTICS', 'Duplicate JSON member')
    return result


def nonfinite(_value):
    raise Refusal('STATISTICS', 'JSON contains a nonfinite constant')


def band_number(value):
    return type(value) is int and 1 <= value <= 2147483647


def zone_id(value):
    return isinstance(value, str) and bool(value.strip()) and len(value.encode('utf-8')) <= 512


def validate_style(value):
    require(isinstance(value, dict) and set(value) == {'schemaVersion', 'upperBounds', 'classes', 'noData'},
            'INVALID_STYLE', 'Style must contain exactly the fixed schema fields')
    require(type(value['schemaVersion']) is int and value['schemaVersion'] == 1, 'INVALID_STYLE', 'Unsupported style schema version')
    bounds = value['upperBounds']
    require(isinstance(bounds, list) and 1 <= len(bounds) <= 3 and all(type(v) in (int, float) and math.isfinite(v) for v in bounds)
            and all(a < b for a, b in zip(bounds, bounds[1:])), 'INVALID_STYLE', 'Bounds must be strictly increasing finite numbers')
    classes = value['classes']
    require(isinstance(classes, list) and len(classes) == len(bounds) + 1, 'INVALID_STYLE', 'Class count must be bounds plus one')
    rows = classes + [value['noData']]
    require(all(isinstance(row, dict) and set(row) == {'label', 'color'} for row in rows),
            'INVALID_STYLE', 'Style classes must contain only label and color')
    labels = [row['label'] for row in rows]
    colors = [row['color'] for row in rows]
    printable = lambda text: isinstance(text, str) and 1 <= len(text) <= 24 and text == text.strip() and all(32 <= ord(c) <= 126 for c in text)
    require(all(printable(label) for label in labels) and len(set(labels)) == len(labels),
            'INVALID_STYLE', 'Style labels must be distinct trimmed printable ASCII')
    color_re = re.compile(r'^#[0-9a-fA-F]{6}$')
    require(all(isinstance(color, str) and color_re.fullmatch(color) and color.lower() != '#ffffff' for color in colors)
            and len({color.lower() for color in colors}) == len(colors), 'INVALID_STYLE', 'Style colors must be unique #RRGGBB values')
    return {'schemaVersion': 1, 'upperBounds': list(bounds),
            'classes': [{'label': row['label'], 'color': row['color'].lower()} for row in classes],
            'noData': {'label': value['noData']['label'], 'color': value['noData']['color'].lower()}}


def read_style(snapshot):
    try:
        with snapshot.destination.open('r', encoding='utf-8') as stream:
            value = json.load(stream, object_pairs_hook=unique_object, parse_constant=nonfinite)
    except (ValueError, RecursionError) as error:
        raise Refusal('INVALID_STYLE', 'Expected a bounded style JSON object') from error
    return validate_style(value)


def read_classes(snapshot, zones, args, max_zones, style):
    try:
        with snapshot.destination.open('r', encoding='utf-8') as stream:
            report = json.load(stream, object_pairs_hook=unique_object, parse_constant=nonfinite)
    except (ValueError, RecursionError) as error:
        raise Refusal('STATISTICS', 'Expected a bounded zonal statistics JSON report') from error
    require(isinstance(report, dict) and report.get('success') is True and report.get('tool') == 'raster.zonal_statistics'
            and report.get('plugin') == 'gis-raster-statistics' and report.get('pluginVersion') == '1.0.0',
            'STATISTICS', 'Expected a raster.zonal_statistics 1.0.0 report')
    require(report.get('zones') == zones.receipt, 'SOURCE_MISMATCH', 'Zone path, size or SHA-256 differs from the report')
    params = report.get('parameters')
    require(isinstance(params, dict) and all(params.get(k) == args[k] for k in ('zones', 'zoneLayer', 'zoneIdField')),
            'SOURCE_MISMATCH', 'Zone layer or ID field differs from the report')
    bands = params.get('bands')
    require(isinstance(bands, list) and 1 <= len(bands) <= 32 and all(map(band_number, bands))
            and len(set(bands)) == len(bands) and args['band'] in bands, 'BAND', 'Selected band is absent from the report')
    results = report.get('results')
    require(isinstance(results, list) and 0 < len(results) <= max_zones * len(bands),
            'STATISTICS', 'Missing results or results exceed maxZones')
    classes = {}
    for row in results:
        require(isinstance(row, dict) and band_number(row.get('band')) and row['band'] in bands and zone_id(row.get('zoneId')),
                'STATISTICS', 'Invalid zone or band in a result row')
        if row['band'] != args['band']:
            continue
        key, count, status = row['zoneId'], row.get('count'), row.get('status')
        require(key not in classes and len(classes) < max_zones and 'mean' in row and type(count) is int and count >= 0,
                'STATISTICS', 'Expected one selected-band result per zone with count and mean')
        mean = row['mean']
        if count == 0:
            require(status == 'EMPTY' and mean is None, 'STATISTICS', 'Empty zones must have a null mean')
            classes[key] = len(style['classes'])
        else:
            require(status == 'OK' and type(mean) in (int, float) and math.isfinite(mean),
                    'STATISTICS', 'Nonempty zones must have a finite mean')
            classes[key] = bisect.bisect_left(style['upperBounds'], mean)
    require(classes, 'BAND', 'Selected band has no zone results')
    return classes


def load_layer(path, args, classes):
    from osgeo import gdal, ogr, osr
    from qgis.core import QgsFeature, QgsGeometry, QgsVectorLayer

    table, field = args['zoneLayer'], args['zoneIdField']
    verify_gpkg(path, table)
    gdal.UseExceptions()
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'], sibling_files=[])
    require(ds is not None and ds.GetFileList() == [str(path)], 'DRIVER', 'Expected one local GeoPackage file')
    source = ds.GetLayerByName(table)
    require(source is not None and source.GetName() == table, 'ZONE_LAYER', 'Named zone layer does not exist')
    definition = source.GetLayerDefn()
    index = definition.GetFieldIndex(field)
    require(index >= 0 and definition.GetFieldDefn(index).GetName() == field
            and definition.GetFieldDefn(index).GetType() in (ogr.OFTString, ogr.OFTInteger, ogr.OFTInteger64),
            'ZONE_ID', 'Use an exact text or integer field name')
    sr = source.GetSpatialRef()
    require(sr is not None and sr.IsProjected() and sr.GetLinearUnits() == 1 and sr.GetAuthorityName(None) == 'EPSG',
            'CRS', 'Use a projected metre CRS with an EPSG code')
    code = sr.GetAuthorityCode(None)
    require(isinstance(code, str) and re.fullmatch(r'[1-9][0-9]{0,7}', code) and code not in ('3857', '3395'),
            'CRS', 'Use a local projected EPSG CRS, not global Mercator')
    canonical = osr.SpatialReference()
    require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'EPSG code was not found')
    canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    sr = sr.Clone()
    sr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(sr.IsSame(canonical), 'CRS', 'GeoPackage CRS differs from its EPSG definition')

    # A memory layer avoids provider URI interpretation, embedded styles and external references.
    layer = QgsVectorLayer(f'MultiPolygon?crs=EPSG:{code}&field=bin:integer', LEGEND_TITLE, 'memory')
    require(layer.isValid() and layer.crs().authid() == f'EPSG:{code}', 'CRS', 'QGIS could not resolve the same EPSG CRS')
    features, seen = [], set()
    for row in source:
        key = row.GetFieldAsString(index) if row.IsFieldSetAndNotNull(index) else ''
        require(zone_id(key) and key in classes and key not in seen, 'ZONE_ID', 'GeoPackage and report must have identical unique zone IDs')
        seen.add(key)
        shape = row.GetGeometryRef()
        require(shape is not None and shape.GetGeometryType() in (ogr.wkbPolygon, ogr.wkbMultiPolygon)
                and not shape.IsEmpty() and all(map(math.isfinite, shape.GetEnvelope())),
                'GEOMETRY', 'Every zone needs a finite 2D polygon or multipolygon')
        geom = QgsGeometry()
        geom.fromWkb(bytes(shape.ExportToWkb()))
        require(not geom.isEmpty() and geom.isGeosValid() and geom.area() > 0, 'GEOMETRY', 'Invalid zone polygon')
        geom.convertToMultiType()
        feature = QgsFeature(layer.fields())
        feature.setGeometry(geom)
        feature.setAttributes([classes[key]])
        features.append(feature)
    require(seen == classes.keys(), 'ZONE_ID', 'GeoPackage and report must have identical unique zone IDs')
    require(layer.dataProvider().addFeatures(features)[0], 'GEOMETRY', 'QGIS could not store zone polygons')
    layer.updateExtents()
    return layer


def render(layer, band, path, style):
    from qgis.PyQt.QtGui import QFont, QFontMetricsF
    from qgis.PyQt.QtCore import QSize
    from qgis.core import (Qgis, QgsCategorizedSymbolRenderer, QgsFillSymbol, QgsLayoutExporter, QgsLayoutItemLabel,
                           QgsLayoutItemLegend, QgsLayoutItemMap, QgsLayoutItemScaleBar, QgsLayoutPoint, QgsLayoutSize,
                           QgsLegendRenderer, QgsLegendStyle, QgsPrintLayout, QgsProject, QgsRectangle, QgsRendererCategory)

    legend_rows = [(row['label'], row['color']) for row in style['classes']] + [(style['noData']['label'], style['noData']['color'])]
    categories = [QgsRendererCategory(i, QgsFillSymbol.createSimple({'color': color, 'outline_style': 'no'}), label)
                  for i, (label, color) in enumerate(legend_rows)]
    layer.setRenderer(QgsCategorizedSymbolRenderer('bin', categories))
    project = QgsProject()
    project.setCrs(layer.crs())
    project.setEllipsoid('NONE')
    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    layout.pageCollection().pages()[0].setPageSize(QgsLayoutSize(210, 140))

    def label(text, y, size, bold=False):
        item = QgsLayoutItemLabel(layout)
        item.setText(text)
        font = QFont('DejaVu Sans', size)
        font.setBold(bold)
        item.setFont(font)
        layout.addLayoutItem(item)
        item.adjustSizeToText()
        item.attemptMove(QgsLayoutPoint(8, y))

    label(TITLE, 5, 22, True)
    label(f'Band {band}   |   CRS: {layer.crs().authid()}', 17, 11)
    label('Exploratory zonal statistics', 129, 10)

    item = QgsLayoutItemMap(layout)
    layout.addLayoutItem(item)
    item.attemptMove(QgsLayoutPoint(8, 27))
    item.attemptResize(QgsLayoutSize(137, 90))
    item.setCrs(layer.crs())
    item.setLayers([layer])
    item.setKeepLayerSet(True)
    item.setFrameEnabled(True)
    item.setId("zone-map")
    extent = QgsRectangle(layer.extent())
    require(extent.width() > 0 and extent.height() > 0, 'GEOMETRY', 'Map extent must have positive area')
    extent.scale(1.12)
    item.zoomToExtent(extent)

    legend = QgsLayoutItemLegend(layout)
    layout.addLayoutItem(legend)
    legend.setTitle(LEGEND_TITLE)
    legend.setLinkedMap(item)
    legend.setAutoUpdateModel(False)
    node = legend.model().rootGroup().addLayer(layer)
    QgsLegendRenderer.setNodeLegendStyle(node, QgsLegendStyle.Hidden)
    legend_title_font = QFont('DejaVu Sans', 13, QFont.Bold)
    legend.setStyleFont(QgsLegendStyle.Title, legend_title_font)
    legend.attemptMove(QgsLayoutPoint(152, 27))
    # Measure the actual export pixels. adjustBoxSize only requests a resize
    # and its immediate layout width may still be the old value.
    pixels_per_mm = WIDTH / 210
    export_pixels_per_point = pixels_per_mm * 25.4 / 72
    for size in range(11, 4, -1):
        probe = QFont('DejaVu Sans')
        probe.setPixelSize(math.ceil(size * export_pixels_per_point))
        metrics = QFontMetricsF(probe)
        required_px = max(metrics.horizontalAdvance(label) for label, _ in legend_rows)
        if required_px <= 270:
            legend.setStyleFont(QgsLegendStyle.SymbolLabel, QFont('DejaVu Sans', size))
            break
    else:
        raise layout_overflow('LEGEND_OVERFLOW', required_px / pixels_per_mm, 270 / pixels_per_mm)
    legend.adjustBoxSize()

    scale = QgsLayoutItemScaleBar(layout)
    layout.addLayoutItem(scale)
    scale.setStyle('Single Box')
    scale.setLinkedMap(item)
    target = item.extent().width() / 10
    require(math.isfinite(target) and target > 0, 'GEOMETRY', 'Cannot fit a metric scale bar')
    exponent = math.floor(math.log10(target))
    decade = 10.0 ** exponent
    segment_m = next(v * decade for v in (5, 2, 1) if target >= v * decade)
    km = segment_m >= 1000
    unit = 'km' if km else 'm'
    scale.setUnits(Qgis.DistanceUnit.Kilometers if km else Qgis.DistanceUnit.Meters)
    scale.setUnitsPerSegment(segment_m / 1000 if km else segment_m)
    scale.setUnitLabel(unit)
    scale.setNumberOfSegments(2)
    scale.setNumberOfSegmentsLeft(0)
    scale.setHeight(2.5)
    scale.setFont(QFont('DejaVu Sans', 10))
    scale.attemptMove(QgsLayoutPoint(8, 119))
    scale.refresh()
    scale_width = scale.sizeWithUnits().width()
    if math.isfinite(scale_width) and scale_width >= 137:
        raise layout_overflow('SCALE_BAR_OVERFLOW', scale_width, 137)
    require(scale.linkedMap() == item and 2 < scale_width < 137,
            'LAYOUT', 'Metric scale bar does not fit its reserved space')

    settings = QgsLayoutExporter.ImageExportSettings()
    settings.imageSize = QSize(WIDTH, HEIGHT)
    settings.generateWorldFile = False
    settings.exportMetadata = False
    status = QgsLayoutExporter(layout).exportToImage(str(path), settings)
    if status != QgsLayoutExporter.Success:
        names = ('Canceled', 'MemoryError', 'FileError', 'PrintError', 'SvgLayerError', 'IteratorError')
        actual = next((name for name in names if status == getattr(QgsLayoutExporter, name)), 'Unknown')
        raise ExportRefusal(dict(code='EXPORT_FAILED', phase='export', reason='EXPORT_RESULT',
                                 fieldRole='output', expected='Success', actual=actual))
    return {'crs': layer.crs().authid(), 'width': WIDTH, 'height': HEIGHT, 'title': TITLE, 'legendTitle': LEGEND_TITLE,
            'legend': [{'label': label, 'color': color} for label, color in legend_rows], 'band': band,
            'scale': {'unit': unit, 'unitsPerSegment': scale.unitsPerSegment(), 'segments': scale.numberOfSegments()}}


def readback(path, limit, style):
    from qgis.PyQt.QtGui import QColor, QImageReader

    require(0 < path.stat().st_size <= limit, 'OUTPUT_LIMIT', 'PNG exceeds maxOutputBytes')
    with path.open('rb') as stream:
        content = stream.read(limit + 1)
    require(content.startswith(b'\x89PNG\r\n\x1a\n') and len(content) <= limit, 'QC_FAILED', 'Expected a bounded PNG')
    reader = QImageReader(str(path), b'png')
    require((reader.size().width(), reader.size().height()) == (WIDTH, HEIGHT), 'QC_FAILED', 'PNG dimensions differ from the layout')
    image = reader.read()
    require(not image.isNull(), 'QC_FAILED', 'Could not decode exported PNG')
    # The fixed template reserves distinct regions for legend swatches and metric scale ink.
    colors = {image.pixel(x, y) for x in range(914, 969) for y in range(162, 399)}
    legend_rows = [(row['label'], row['color']) for row in style['classes']] + [(style['noData']['label'], style['noData']['color'])]
    require(all(QColor(color).rgb() in colors for _, color in legend_rows), 'QC_FAILED', 'A legend color is missing from the PNG')
    require(any(image.pixelColor(x, y).value() < 64 for x in range(48, 290) for y in range(715, 772)),
            'QC_FAILED', 'The scale bar region is blank')
    return content


def execute(job, temp):
    args, limits = job['args'], job['limits']
    require(isinstance(args, dict) and set(args).issubset({'zones', 'statistics', 'style', 'zoneLayer', 'zoneIdField', 'band', 'output'})
            and {'zones', 'statistics', 'zoneLayer', 'zoneIdField', 'band', 'output'}.issubset(args),
            'INPUT', 'Unexpected layout parameters')
    for key in ('zoneLayer', 'zoneIdField'):
        require(isinstance(args[key], str) and 0 < len(args[key]) <= 256 and all(ord(c) >= 32 for c in args[key]),
                'INPUT', f'Use a literal {key} name')
    require(band_number(args['band']), 'BAND', 'Use a one-based band number')
    zones_path = relative(args['zones'], '.gpkg')
    stats_path = relative(args['statistics'], '.json')
    style_path = relative(args['style'], '.json') if 'style' in args else None
    require(style_path is None or len({args['zones'], args['statistics'], style_path}) == 3,
            'INPUT', 'Zones, statistics and style must be distinct files')
    output = png_leaf(args['output'])
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        require(not exists(root, output), 'OUTPUT_EXISTS', 'Choose a new output file name')
        zones = Snapshot(root, zones_path, temp / 'zones.gpkg', limits['maxFileBytes'])
        stats = Snapshot(root, stats_path, temp / 'statistics.json', min(limits['maxFileBytes'], REPORT_LIMIT))
        style_snapshot = Snapshot(root, style_path, temp / 'style.json', min(limits['maxFileBytes'], 4096)) if style_path else None
        style = read_style(style_snapshot) if style_snapshot else validate_style(BASELINE_STYLE)
        classes = read_classes(stats, zones, args, limits['maxZones'], style)
        layer = load_layer(zones.destination, args, classes)
        path = temp / 'layout.png'
        layout = render(layer, args['band'], path, style)
        content = readback(path, limits['maxOutputBytes'], style)
        sha = hashlib.sha256(content).hexdigest()

        def verify_workspace(expected=None):
            with ExitStack() as check:
                actual = workspace(job['root'], job['trustedRoots'], check)
                require(os.path.samestat(os.fstat(root), os.fstat(actual)), 'OUTPUT_CHANGED', 'Workspace moved during export')
                if expected is not None:
                    require(identity(os.stat(output, dir_fd=actual, follow_symlinks=False)) == expected,
                            'OUTPUT_CHANGED', 'Published path no longer refers to the verified PNG')
                zones.verify(actual)
                stats.verify(actual)
                if style_snapshot is not None:
                    style_snapshot.verify(actual)

        verify_workspace()
        verify_workspace(publish(root, output, content, sha))
        return {'success': True, 'tool': TOOL, **job['context'], 'backend': {'name': 'PyQGIS', 'version': job['qgisVersion']},
                'output': {'path': output, 'sha256': sha, 'sizeBytes': len(content), 'mediaType': 'image/png'},
                'inputs': [zones.receipt, stats.receipt] + ([style_snapshot.receipt] if style_snapshot is not None else []), 'qc': {'status': 'PASSED', 'readbackPassed': True,
                                                               'zoneCount': len(classes), 'sourceMatch': True},
                'layout': layout, 'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    file_limit = max(limits['maxFileBytes'], limits['maxOutputBytes'], 1 << 20)
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit,) * 2)
    temp = Path.cwd()
    try:
        deny_network()
        from qgis.core import Qgis, QgsApplication
        from osgeo import gdal
    except (ImportError, OSError, RuntimeError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configure system Python with PyQGIS, GDAL and libseccomp') from error
    require(Qgis.QGIS_VERSION == job['qgisVersion'], 'VERSION', 'System PyQGIS version differs from the configured version')
    for key, value in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_NUM_THREADS': '1',
                       'OGR_SQLITE_LOAD_EXTENSIONS': '', 'OGR_SQLITE_USE_OGR_VFS': 'NO', 'PROJ_NETWORK': 'OFF'}.items():
        gdal.SetConfigOption(key, value)
    QgsApplication.setPrefixPath(job['qgisPrefix'], True)
    app = QgsApplication([], False, str(temp / 'qgis'))
    app.setMaxThreads(1)
    app.initQgis()
    # Resolve expected failures before unloading QGIS providers. Traceback frames
    # can hold live layer objects until the exception has been handled.
    result = result_or_refusal(execute, job, temp)
    app.exitQgis()
    return result


def result_or_refusal(operation, *args):
    try:
        return operation(*args)
    except ExportRefusal as error:
        return {'success': False, 'error': error.diagnostic}
    except Refusal as error:
        return {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError):
        return {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Worker resource limit exceeded'}
    except FileNotFoundError:
        return {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or its directory is missing'}
    except PermissionError:
        return {'success': False, 'code': 'PERMISSION', 'message': 'Access or exclusive publication was denied'}
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        return {'success': False, 'code': 'LAYOUT_FAILED', 'message': 'Layout failed; inspect the destination before retrying'}

def read_job():
    require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
    with open(sys.argv[2], 'rb') as stream:
        data = stream.read(65537)
    require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
    return run(json.loads(data))


def main():
    result = result_or_refusal(read_job)
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
