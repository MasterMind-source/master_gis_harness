"""Bounded layer edits and feature queries for the Mode B Qt thread."""
from itertools import islice
import json
import math
import re

from qgis.PyQt.QtCore import QDate, QDateTime, QTime, Qt
from qgis.PyQt.QtGui import QColor
from qgis.core import (
    Qgis, QgsCategorizedSymbolRenderer, QgsClassificationEqualInterval, QgsClassificationJenks,
    QgsClassificationPrettyBreaks, QgsClassificationQuantile, QgsColorRampShader,
    QgsExpression, QgsExpressionContext, QgsFeatureRequest, QgsGeometry,
    QgsGradientColorRamp, QgsGradientStop, QgsGraduatedSymbolRenderer, QgsPointXY,
    QgsRasterLayer, QgsRasterShader, QgsRectangle, QgsSingleBandPseudoColorRenderer,
    QgsSingleSymbolRenderer, QgsSymbol, QgsVariantUtils, QgsVectorLayer,
)


class Refused(Exception):
    pass


def require(condition, code="INVALID_INPUT"):
    if not condition:
        raise Refused(code)


def bounds(rect):
    return [rect.xMinimum(), rect.yMinimum(), rect.xMaximum(), rect.yMaximum()]


def wire_fid(fid):
    return fid if abs(fid) < 2**53 else str(fid)


def bounded_text(text, length):
    return text.encode("utf-16-le", errors="replace")[:length * 2].decode("utf-16-le", errors="ignore")


_RAMPS = {
    "viridis": "#440154 #3b528b #21918c #5ec962 #fde725",
    "magma": "#000004 #51127c #b73779 #fc8961 #fcfdbf",
    "plasma": "#0d0887 #7e03a8 #cc4778 #f89540 #f0f921",
    "spectral": "#d7191c #fdae61 #ffffbf #abdda4 #2b83ba",
    "blues": "#f7fbff #c6dbef #6baed6 #2171b5 #08306b",
    "reds": "#fff5f0 #fcbba1 #fb6a4a #cb181d #67000d",
    "greens": "#f7fcf5 #c7e9c0 #74c476 #238b45 #00441b",
    "rdylgn": "#d73027 #fc8d59 #ffffbf #91cf60 #1a9850",
    "terrain": "#333399 #00a6ca #66cc66 #e6cc99 #ffffff",
}
_METHODS = {
    "equal_interval": QgsClassificationEqualInterval, "quantile": QgsClassificationQuantile,
    "jenks": QgsClassificationJenks, "pretty": QgsClassificationPrettyBreaks,
}
_MAX_CATEGORIES = 64
_MAX_SELECTION = 1000


def _vector_renderer(layer, classification, ramp):
    current = layer.renderer()
    if classification is None:
        require(isinstance(current, (QgsSingleSymbolRenderer, QgsCategorizedSymbolRenderer, QgsGraduatedSymbolRenderer)))
        renderer = current.clone()
        if isinstance(renderer, QgsSingleSymbolRenderer):
            renderer.symbol().setColor(ramp.color(0))
        else:
            renderer.updateColorRamp(ramp)
        return renderer

    require("band" not in classification)
    kind = classification["kind"]
    symbol = current.symbol().clone() if isinstance(current, QgsSingleSymbolRenderer) else QgsSymbol.defaultSymbol(layer.geometryType())
    require(symbol is not None)
    if kind == "single":
        symbol.setColor(ramp.color(0))
        return QgsSingleSymbolRenderer(symbol)

    field = classification.get("field")
    index = layer.fields().indexFromName(field) if field else -1
    require(index >= 0)
    if kind == "categorized":
        values = layer.uniqueValues(index, _MAX_CATEGORIES + 1)
        require(0 < len(values) <= _MAX_CATEGORIES)
        categories = QgsCategorizedSymbolRenderer.createCategories(sorted(values, key=str), symbol, layer, field)
        renderer = QgsCategorizedSymbolRenderer(field, categories)
        renderer.setSourceSymbol(symbol)
    else:
        require(layer.fields()[index].isNumeric())
        renderer = QgsGraduatedSymbolRenderer(field)
        renderer.setSourceSymbol(symbol)
        renderer.setClassificationMethod(_METHODS[classification["method"]]())
        error = renderer.updateClasses(layer, classification["classes"])
        require(not error and renderer.ranges())
    renderer.updateColorRamp(ramp)
    return renderer


def _raster_values(layer, band, exact):
    width, height = layer.width(), layer.height()
    if exact:
        require(0 < width * height <= 262144)
    else:
        width, height = min(width, 256), min(height, 256)
    block = layer.dataProvider().block(band, layer.extent(), width, height)
    require(block is not None and block.isValid())
    values = []
    for index in range(width * height):
        if not block.isNoData(index):
            value = block.value(index)
            if math.isfinite(value):
                values.append(value)
    require(values)
    return values


def _raster_renderer(layer, classification, ramp, colors):
    current = layer.renderer()
    require(classification is None or "field" not in classification)
    interpolation = Qgis.ShaderInterpolationMethod
    if classification is None and isinstance(current, QgsSingleBandPseudoColorRenderer):
        shader = current.shader()
        existing = shader.rasterShaderFunction() if shader else None
        if isinstance(existing, QgsColorRampShader) and existing.colorRampType() != interpolation.Linear:
            renderer = current.clone()
            shader = renderer.shader().rasterShaderFunction()
            items = shader.colorRampItemList()
            for index, item in enumerate(items):
                item.color = ramp.color(index / max(1, len(items) - 1))
            shader.setColorRampItemList(items)
            shader.setSourceColorRamp(ramp)
            return renderer

    band = (classification or {}).get("band", current.inputBand() if current.inputBand() > 0 else 1)
    require(band <= layer.bandCount())
    kind = classification["kind"] if classification else "single"
    values = _raster_values(layer, band, kind == "categorized")
    minimum, maximum = min(values), max(values)
    make_item = QgsColorRampShader.ColorRampItem
    if kind == "categorized":
        unique = sorted(set(values))
        require(len(unique) <= _MAX_CATEGORIES)
        items = [make_item(value, ramp.color(index / max(1, len(unique) - 1)), str(value))
                 for index, value in enumerate(unique)]
        mode = interpolation.Exact
    elif kind == "graduated":
        ranges = _METHODS[classification["method"]]().classes(values, classification["classes"])
        require(ranges and all(math.isfinite(row.upperBound()) for row in ranges))
        items = [make_item(row.upperBound(), ramp.color(index / max(1, len(ranges) - 1)), row.label())
                 for index, row in enumerate(ranges)]
        mode = interpolation.Discrete
    else:
        items = [make_item(minimum + (maximum - minimum) * index / (len(colors) - 1), color)
                 for index, color in enumerate(colors)] if minimum != maximum else [make_item(minimum, colors[0])]
        mode = interpolation.Linear
    function = QgsColorRampShader(minimum, maximum, ramp, mode)
    function.setColorRampItemList(items)
    shader = QgsRasterShader(minimum, maximum)
    shader.setRasterShaderFunction(function)
    renderer = QgsSingleBandPseudoColorRenderer(layer.dataProvider(), band, shader)
    renderer.copyCommonProperties(current)
    renderer.setClassificationMin(minimum)
    renderer.setClassificationMax(maximum)
    return renderer


def set_layer_style(layer, params):
    require(isinstance(layer, (QgsVectorLayer, QgsRasterLayer)) and layer.renderer() is not None)
    vector = isinstance(layer, QgsVectorLayer)
    if "colorRamp" in params or "classification" in params:
        stops = params.get("colorRamp", "viridis")
        colors = [QColor(color) for color in (_RAMPS[stops].split() if isinstance(stops, str) else stops)]
        ramp = QgsGradientColorRamp(colors[0], colors[-1], False,
                                   [QgsGradientStop(i / (len(colors) - 1), color)
                                    for i, color in enumerate(colors[1:-1], start=1)])
        classification = params.get("classification")
        renderer = (_vector_renderer(layer, classification, ramp) if vector
                    else _raster_renderer(layer, classification, ramp, colors))
        layer.setRenderer(renderer)
    target = layer if vector else layer.renderer()
    if "opacity" in params:
        target.setOpacity(params["opacity"])
    layer.triggerRepaint()
    return dict(opacity=target.opacity())


# Only admit field references, literals and operators with shared QGIS/OGR syntax.
# Canonical quoting keeps names and string contents from becoming provider operators.
_TOKEN = re.compile(
    r"""\s+|"[^"\\\x00-\x1f]+"|'(?:''|[^'\\\x00-\x1f])*'|[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"""
    r"""|[^\W\d]\w*|<>|!=|<=|>=|[()=<> ,]"""
)
_KEYWORDS = {"AND", "OR", "NOT", "IS", "NULL", "IN", "BETWEEN", "LIKE"}


def _predicate(layer, text):
    tokens = []
    position = 0
    for match in _TOKEN.finditer(text):
        require(match.start() == position, "INVALID_EXPRESSION")
        position = match.end()
        token = match.group()
        if token.isspace():
            continue
        if token[0] == '"' or (token[0].isidentifier() and token.upper() not in _KEYWORDS):
            name = token[1:-1] if token[0] == '"' else token
            require(layer.fields().indexFromName(name) >= 0, "INVALID_EXPRESSION")
            token = QgsExpression.quotedColumnRef(name)
        tokens.append(token)
    require(position == len(text) and tokens, "INVALID_EXPRESSION")
    sql = " ".join(tokens)
    expression = QgsExpression(sql)
    context = QgsExpressionContext()
    context.setFields(layer.fields())
    require(not expression.hasParserError() and expression.prepare(context), "INVALID_EXPRESSION")
    return sql


def _fid_predicate(fids):
    return "$id IN (" + ",".join(map(str, fids)) + ")"


def _filter_fids(layer, request, fids):
    # OGR's direct feature-ID lookup can bypass the provider's subset.
    if layer.subsetString():
        return request.setFilterExpression(_fid_predicate(fids))
    return request.setFilterFids(list(fids))


def features_with_fids(layer, fids):
    if not fids:
        return set()
    request = QgsFeatureRequest().setFlags(Qgis.FeatureRequestFlag.NoGeometry).setNoAttributes()
    _filter_fids(layer, request, fids)
    return {feature.id() for feature in layer.getFeatures(request)}


def set_layer_filter(layer, params, project):
    raw = params["expression"]
    subset = _predicate(layer, raw) if raw is not None else ""
    previous = layer.subsetString()
    selected = set(layer.selectedFeatureIds())
    dirty = project.isDirty()
    probe = layer.clone()
    require(probe.isValid() and probe.setSubsetString(subset), "INVALID_EXPRESSION")
    matched = probe.featureCount()
    require(matched >= 0, "INVALID_EXPRESSION")
    retained = features_with_fids(probe, selected)
    if not layer.setSubsetString(subset):
        require(layer.subsetString() == previous or layer.setSubsetString(previous), "SYNC_FAILED")
        layer.selectByIds(list(selected))
        project.setDirty(dirty)
        raise Refused("INVALID_EXPRESSION")
    layer.selectByIds(list(retained))
    layer.triggerRepaint()
    return dict(expression=raw, matchedCount=matched)


def _scalar(value):
    if value is None or QgsVariantUtils.isNull(value):
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return wire_fid(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return bounded_text(value, 2048)
    if isinstance(value, (QDate, QDateTime, QTime)):
        return value.toString(Qt.DateFormat.ISODateWithMs)
    return None


def query_attributes(layer, params):
    fields = layer.fields()
    require(len(fields) <= 256 and all(bounded_text(field.name(), 256) == field.name() for field in fields))
    columns = [dict(name=field.name(), type=bounded_text(field.typeName(), 128)) for field in fields]
    selected = sorted(layer.selectedFeatureIds())
    request = QgsFeatureRequest().setFlags(Qgis.FeatureRequestFlag.NoGeometry)
    predicate = _predicate(layer, params["filterExpression"]) if "filterExpression" in params else None
    order = params.get("orderBy")
    if order:
        require(fields.indexFromName(order["field"]) >= 0)
    total = layer.featureCount()
    require(total >= 0, "PROJECT_FAILED")
    if params.get("selectedOnly"):
        if not selected:
            return dict(columns=columns, rows=[], totalCount=total, filteredCount=0, selectedFids=[])
        if predicate is None:
            _filter_fids(layer, request, selected)
        else:
            predicate = f"({predicate}) AND {_fid_predicate(selected)}"
    if predicate is not None:
        request.setFilterExpression(predicate)
        filtered = sum(1 for _ in layer.getFeatures(request))
    else:
        filtered = len(selected) if params.get("selectedOnly") else total
    if order:
        request.addOrderBy(QgsExpression.quotedColumnRef(order["field"]), order["direction"] == "asc", False)
    request.addOrderBy("$id")
    offset, limit = params["offset"], params["limit"]
    request.setLimit(offset + limit)
    result = dict(columns=columns, rows=[], totalCount=total, filteredCount=filtered,
                  selectedFids=list(map(wire_fid, selected)))
    size = len(json.dumps(result, allow_nan=False))
    for feature in islice(layer.getFeatures(request), offset, offset + limit):
        row = dict(fid=wire_fid(feature.id()), values=[_scalar(value) for value in feature.attributes()])
        size += len(json.dumps(row, allow_nan=False)) + 2
        require(size <= 1024 * 1024)
        result["rows"].append(row)
    return result


def closest_feature(layer, request, point, radius):
    target = QgsGeometry.fromPointXY(point)
    best = None
    for feature in layer.getFeatures(request):
        distance = feature.geometry().distance(target)
        if 0 <= distance <= radius:
            candidate = distance, feature.id()
            if best is None or candidate < best:
                best = candidate
    return best[1] if best is not None else None


def _selection_hits(layer, params, request):
    if "fids" in params:
        fids = {int(fid) for fid in params["fids"]}
        require(features_with_fids(layer, fids) == fids)
        return fids
    if "point" in params:
        x, y, radius = (params["point"][key] for key in ("x", "y", "tolerance"))
        request.setFilterRect(QgsRectangle(x - radius, y - radius, x + radius, y + radius))
        fid = closest_feature(layer, request, QgsPointXY(x, y), radius)
        return {fid} if fid is not None else set()

    box = QgsRectangle(*params["bbox"])
    request.setFilterRect(box)
    matches = set()
    for feature in layer.getFeatures(request):
        if feature.geometry().intersects(box):
            matches.add(feature.id())
            require(len(matches) <= _MAX_SELECTION)
    return matches


def select_features(layer, params, project):
    request = QgsFeatureRequest().setNoAttributes().setDestinationCrs(project.crs(), project.transformContext())
    mode = params["mode"]
    hits = set() if mode == "clear" else _selection_hits(layer, params, QgsFeatureRequest(request))
    previous = set(layer.selectedFeatureIds())
    if mode == "add":
        hits |= previous
    elif mode == "toggle":
        hits ^= previous
    require(len(hits) <= _MAX_SELECTION)

    extent = None
    if hits:
        for feature in layer.getFeatures(_filter_fids(layer, request, hits)):
            if feature.hasGeometry() and not feature.geometry().isEmpty():
                left, bottom, right, top = bounds(feature.geometry().boundingBox())
                if not all(math.isfinite(value) for value in (left, bottom, right, top)):
                    continue
                extent = [min(left, extent[0]), min(bottom, extent[1]), max(right, extent[2]), max(top, extent[3])] \
                    if extent else [left, bottom, right, top]
    selected = sorted(hits)
    layer.selectByIds(selected)
    return dict(selectedFids=list(map(wire_fid, selected)), selectedExtent=extent, selectedCount=len(selected))
