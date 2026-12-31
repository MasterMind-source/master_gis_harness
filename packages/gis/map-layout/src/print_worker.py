"""Render a bounded native QGIS print layout from frozen local layers or a portable QPT."""

import base64
import json
import math
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal as LayerRefusal
from safe_xml import Refusal, configure_qgis, parse_xml, read_xml, require

IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
RULE_TOKEN = re.compile(r"""
    "(?:[^"\r\n]|"")+" | '(?:[^'\\\r\n]|\\[^\r\n]|'')*'
    | [+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?
    | \b(?:AND|IS|NOT|NULL|TRUE|FALSE)\b
    | [ \t\r\n]+ | [()] | != | [=<>]
""", re.ASCII | re.IGNORECASE | re.VERBOSE)
SPEC_TAG = "DshCartographySpec"
RECT = {"x", "y", "width", "height"}
FRAME = RECT | {"id", "role", "layers", "crs", "extent"}
COMPONENTS = {"title", "metadata", "legend", "scaleBar", "northArrow", "neatline"}
ITEM_PREFIX = "dsh-"
WORKER_FAILURES = (Refusal, LayerRefusal, ImportError, OSError, RuntimeError, ValueError, MemoryError, OverflowError,
                   ET.ParseError)


class DiagnosticRefusal(Refusal):
    """Carry a closed diagnostic across QGIS teardown."""

    def __init__(self, diagnostic):
        super().__init__(diagnostic["code"], diagnostic["reason"])
        self.diagnostic = diagnostic


def require_export_success(result):
    """Refuse a QGIS export with a recognized result name or Unknown."""
    from qgis.core import QgsLayoutExporter

    if result == QgsLayoutExporter.Success:
        return
    failures = ("Canceled", "MemoryError", "FileError", "PrintError", "SvgLayerError", "IteratorError")
    actual = next((name for name in failures if result == getattr(QgsLayoutExporter, name)), "Unknown")
    raise DiagnosticRefusal(dict(code="EXPORT_FAILED", phase="export", reason="EXPORT_RESULT",
                                 fieldRole="output", expected="Success", actual=actual))


def require_fitted_size(item, box):
    """Refuse if the rendered legend or scale bar exceeds its reserved size."""
    from qgis.core import QgsLayoutItemLegend

    size = item.sizeWithUnits()
    reason = "LEGEND_OVERFLOW" if isinstance(item, QgsLayoutItemLegend) else "SCALE_BAR_OVERFLOW"
    for actual, available in ((size.width(), box["width"]), (size.height(), box["height"])):
        require(math.isfinite(actual) and math.isfinite(available), "INVALID_LAYOUT", "Use finite layout dimensions.")
        if actual > available:
            raise DiagnosticRefusal(dict(code="LAYOUT_OVERFLOW", phase="layout", reason=reason,
                                         actualMm=min(1_000_000, max(0, math.ceil(actual))),
                                         availableMm=min(1_000_000, max(0, math.floor(available)))))


def refusal_diagnostic(error, fallback):
    """Project an expected failure onto the closed diagnostic fields."""
    if isinstance(error, DiagnosticRefusal):
        return error.diagnostic
    code = error.code if isinstance(error, (Refusal, LayerRefusal)) else None
    if code == "LAYOUT_REVISION_BINDING_MISMATCH":
        fields = ("OUTPUT_QC_FAILED", "layout", "MISMATCH")
    elif code == "BUDGET_EXCEEDED":
        fields = ("RESOURCE_LIMIT", "export", "LIMIT_EXCEEDED")
    elif isinstance(error, (MemoryError, OverflowError)) or code in (
        "ATLAS_QA_PAGE_LIMIT", "ATLAS_QA_BUDGET_EXCEEDED"
    ):
        fields = ("RESOURCE_LIMIT", "execute", "LIMIT_EXCEEDED")
    elif isinstance(error, ImportError) or code in ("VERSION", "BACKEND_UNAVAILABLE"):
        fields = ("BACKEND_UNAVAILABLE", "preflight", "UNAVAILABLE")
    elif isinstance(error, FileNotFoundError):
        fields = ("INVALID_INPUT", "input", "MISSING")
    elif code in ("INVALID_LAYOUT", "INVALID_QPT"):
        fields = (code, "layout", "INVALID")
    elif code in ("INVALID_LAYOUT_REVISION", "LAYOUT_REVISION_TARGET_REFUSED"):
        fields = ("INVALID_LAYOUT", "layout", "INVALID")
    elif code in ("INVALID_LAYER", "INVALID_STYLE", "INVALID_LABELING", "INVALID_ATLAS"):
        fields = (code, "input", "INVALID")
    elif code in ("DRIVER", "ZONE_LAYER"):
        fields = ("INVALID_LAYER", "input", "INVALID")
    elif code in ("INVALID_VISUAL_QA", "INVALID_SELECTION", "UNSAFE_XML", "INPUT_FORMAT", "UNSAFE_SVG"):
        fields = ("INVALID_INPUT", "input", "INVALID")
    elif code in ("SELECTION_DRIFT", "ASSET_SNAPSHOT_DRIFT"):
        fields = ("INVALID_INPUT", "input", "MISMATCH")
    elif code == "UNKNOWN_SYMBOL":
        fields = ("INVALID_STYLE", "input", "MISSING")
    elif code == "FONT_UNAVAILABLE":
        fields = (code, "layout", "UNAVAILABLE")
    elif code == "GEOPDF_UNAVAILABLE":
        fields = (code, "export", "UNAVAILABLE")
    elif code == "EMPTY_ATLAS":
        fields = ("INVALID_ATLAS", "layout", "EMPTY")
    elif code in ("INVALID_EXPRESSION", "INVALID_ATLAS_QA_POLICY"):
        fields = ("INVALID_ATLAS", "input", "INVALID")
    elif code == "OUTPUT_QC_FAILED":
        fields = (code, "export", "FAILED")
    elif code == "EXPORT_FAILED":
        fields = (code, "export", "WRITE_FAILED")
    elif code == "ATLAS_FAILED":
        fields = (code, "layout", "FAILED")
    else:
        fields = (fallback, "execute", "FAILED")
    code, phase, reason = fields
    return dict(code=code, phase=phase, reason=reason)


def fields(value, required, optional=()):
    require(isinstance(value, dict) and required <= value.keys() <= required | set(optional),
            "INVALID_LAYOUT", "The layout spec contains missing or unexpected fields.")


def finite(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def printable(value, maximum=256):
    return isinstance(value, str) and 0 < len(value.strip()) <= maximum and len(value) <= maximum and value.isprintable()


def identifier(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value)


def validate_spec(spec, layer_ids):
    """Validate dimensions, layer references and finite map coordinates before Qt initialization."""
    fields(spec, {"page", "frames", "title"}, COMPONENTS - {"title"})
    page = spec["page"]
    fields(page, {"width", "height", "dpi"})
    pw, ph, dpi = page["width"], page["height"], page["dpi"]
    require(finite(pw, 50, 600) and finite(ph, 50, 600) and type(dpi) is int and 72 <= dpi <= 450
            and math.ceil(pw * dpi / 25.4) * math.ceil(ph * dpi / 25.4) <= 25_000_000,
            "INVALID_LAYOUT", "Use a 50–600 mm page at 72–450 DPI with up to 25 million pixels.")

    def rect(row):
        x, y, width, height = (row[key] for key in ("x", "y", "width", "height"))
        require(finite(x, 0, pw) and finite(y, 0, ph) and finite(width, 1, pw) and finite(height, 1, ph)
                and x + width <= pw and y + height <= ph,
                "INVALID_LAYOUT", "Each item rectangle must fit on the page.")

    for name in COMPONENTS:
        if name not in spec:
            continue
        row = spec[name]
        fields(row, RECT | ({"text", "fontSize"} if name in ("title", "metadata") else {"title"} if name == "legend" else set()))
        rect(row)
        if name in ("title", "metadata"):
            require(printable(row["text"]) and finite(row["fontSize"], 5, 48),
                    "INVALID_LAYOUT", "Use one printable line of title or metadata text and a 5–48 point font.")
        if name == "legend":
            require(printable(row["title"], 80), "INVALID_LAYOUT", "Provide a printable legend title.")
    frames = spec["frames"]
    require(isinstance(frames, list) and 1 <= len(frames) <= 8, "INVALID_LAYOUT", "Provide one primary map and up to seven insets.")
    ids = set()
    for i, frame in enumerate(frames):
        fields(frame, FRAME, {"rotation", "grid"})
        rect(frame)
        key = frame["id"]
        require(identifier(key) and key not in ids and frame["role"] == ("primary" if i == 0 else "inset"),
                "INVALID_LAYOUT", "Use unique frame IDs and place the primary frame first.")
        ids.add(key)
        refs = frame["layers"]
        require(isinstance(refs, list) and 1 <= len(refs) <= 32 and all(identifier(ref) for ref in refs)
                and len(set(refs)) == len(refs) and set(refs) <= layer_ids,
                "INVALID_LAYOUT", "Every frame needs distinct bound layer IDs.")
        require(isinstance(frame["crs"], str) and re.fullmatch(r"EPSG:[1-9][0-9]{0,7}", frame["crs"]),
                "INVALID_LAYOUT", "Use an EPSG CRS for each frame.")
        extent = frame["extent"]
        require(isinstance(extent, list) and len(extent) == 4 and all(finite(v, -1e10, 1e10) for v in extent)
                and extent[0] < extent[2] and extent[1] < extent[3],
                "INVALID_LAYOUT", "Use a finite, strictly ordered frame extent.")
        require(finite(frame.get("rotation", 0), -180, 180), "INVALID_LAYOUT", "Map rotation must be between −180 and 180 degrees.")
        if "grid" in frame:
            grid = frame["grid"]
            fields(grid, {"intervalX", "intervalY"}, {"annotations"})
            span = max(extent[2] - extent[0], extent[3] - extent[1])
            ratio = max(frame["width"] / frame["height"], frame["height"] / frame["width"])
            require(all(finite(grid[key], span * ratio / 200, 1e10) for key in ("intervalX", "intervalY"))
                    and type(grid.get("annotations", False)) is bool,
                    "INVALID_LAYOUT", "Use grid intervals that produce at most 200 lines per axis.")
    return spec


def parse_qpt(path, layer_ids):
    """Import composition metadata from the portable QPT profile without loading project or layout actions."""
    root = read_xml(path, "qpt")
    specs = root.findall(SPEC_TAG)
    require(len(specs) == 1 and specs[0].get("version") == "1" and specs[0].text,
            "INVALID_QPT", "Expected a portable version 1 QPT exported by this layout engine.")
    try:
        spec = validate_spec(json.loads(specs[0].text), layer_ids)
    except (ValueError, RecursionError) as error:
        raise Refusal("INVALID_QPT", "The QPT has invalid cartography metadata.") from error
    expected = {ITEM_PREFIX + "map-" + frame["id"] for frame in spec["frames"]}
    expected.update(ITEM_PREFIX + name for name in COMPONENTS if name in spec)
    observed = [node.get("id") for node in root.findall("LayoutItem") if (node.get("id") or "").startswith(ITEM_PREFIX)]
    require(len(observed) == len(expected) and set(observed) == expected,
            "INVALID_QPT", "The native QPT items do not match its cartography metadata.")
    return spec


def qml_document(path):
    """Admit renderer-only QML with quoted-field literal comparisons and NULL tests."""
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import (QgsExpression, QgsExpressionNodeBinaryOperator, QgsExpressionNodeColumnRef,
                           QgsExpressionNodeLiteral, QgsExpressionNodeUnaryOperator)

    def predicate(node):
        binary = QgsExpressionNodeBinaryOperator
        if not isinstance(node, binary):
            return False
        left, right = node.opLeft(), node.opRight()
        if node.op() == binary.boAnd:
            return predicate(left) and predicate(right)
        if not isinstance(left, QgsExpressionNodeColumnRef):
            return False
        if node.op() in {binary.boIs, binary.boIsNot}:
            return isinstance(right, QgsExpressionNodeLiteral) and right.value() is None
        if node.op() not in {binary.boEQ, binary.boNE, binary.boLT, binary.boLE, binary.boGT, binary.boGE}:
            return False
        if isinstance(right, QgsExpressionNodeUnaryOperator):
            operand = right.operand()
            return (right.op() == QgsExpressionNodeUnaryOperator.uoMinus
                    and isinstance(operand, QgsExpressionNodeLiteral)
                    and type(operand.value()) in (int, float) and math.isfinite(operand.value()))
        return isinstance(right, QgsExpressionNodeLiteral) and (
            type(right.value()) is not float or math.isfinite(right.value()))

    root = read_xml(path, "qml")
    renderer = root.find("renderer-v2")
    raster = root.find("./pipe/rasterrenderer")
    require((renderer is None) != (raster is None), "INVALID_STYLE", "QML must declare one vector or raster renderer.")
    if renderer is not None:
        require(renderer.get("type") in {"singleSymbol", "categorizedSymbol", "RuleRenderer", "graduatedSymbol"},
                "INVALID_STYLE", "Unsupported vector renderer.")
        for rule in renderer.iter("rule"):
            condition = rule.get("filter")
            if condition and condition != "ELSE":
                require(len(condition) <= 1024, "INVALID_STYLE", "A QML rule filter exceeds the length limit.")
                # The QGIS AST discards identifier quotes and comments.
                require("".join(RULE_TOKEN.findall(condition)) == condition, "INVALID_STYLE",
                        "QML rule filters must use quoted feature fields and literal values.")
                expression = QgsExpression(condition)
                require(not expression.hasParserError() and predicate(expression.rootNode()),
                        "INVALID_STYLE", "QML rule filters must compare feature fields with literals or test them for NULL.")
        for properties in renderer.iter("data_defined_properties"):
            require(all(node.get("value", "").lower() not in {"true", "1"} for node in properties.iter("Option")
                        if node.get("name") == "active"), "INVALID_STYLE", "QML data-defined symbol properties are unsupported.")
        for symbol in renderer.iter("layer"):
            class_ = symbol.get("class")
            require(class_ in {"SimpleMarker", "SimpleLine", "SimpleFill", "SvgMarker"},
                    "INVALID_STYLE", "QML includes an unsupported symbol layer.")
            if class_ == "SvgMarker":
                names = [node.get("value", "") for node in symbol.iter("Option") if node.get("name") == "name"]
                require(len(names) == 1 and names[0].startswith("base64:"), "INVALID_STYLE", "QML SVG markers must be embedded.")
                parse_xml(base64.b64decode(names[0][7:], validate=True), "svg")
    else:
        require(raster.get("type") in {"singlebandpseudocolor", "hillshade", "multibandcolor"},
                "INVALID_STYLE", "Unsupported raster renderer.")
        # Drop additional pipe stages and style categories before passing XML to QGIS.
        pipe = root.find("pipe")
        for child in list(pipe):
            if child is not raster:
                pipe.remove(child)
    for child in list(root):
        if child is not renderer and child.tag not in {"pipe" if raster is not None else "layerGeometryType"}:
            root.remove(child)
    doc = QDomDocument()
    reply = doc.setContent(ET.tostring(root, encoding="utf-8"))
    require(reply[0], "INVALID_STYLE", "Qt refused the verified QML.")
    return doc, renderer, raster


def load_layers(bindings, inputs, project):
    from osgeo import gdal
    from qgis.core import QgsFeatureRenderer, QgsMapLayer, QgsRasterLayer, QgsReadWriteContext, QgsVectorLayer

    gdal.UseExceptions()
    result = {}
    for row in bindings:
        path = inputs / row["alias"]
        suffix = path.suffix
        driver = {".tif": "GTiff", ".tiff": "GTiff", ".gpkg": "GPKG", ".geojson": "GeoJSON"}[suffix]
        is_raster = driver == "GTiff"
        mode = gdal.OF_RASTER if is_raster else gdal.OF_VECTOR
        try:
            dataset = gdal.OpenEx(str(path), mode | gdal.OF_READONLY, allowed_drivers=[driver], sibling_files=[])
            require(dataset is not None, "INVALID_LAYER", "Use a dataset of the declared file type.")
            with dataset:
                require(dataset.GetFileList() == [str(path)], "INVALID_LAYER", "Use a self-contained dataset.")
            if driver == "GPKG":
                from files import verify_gpkg
                verify_gpkg(path, row["layerName"])
        except (RuntimeError, sqlite3.Error) as error:
            raise DiagnosticRefusal(dict(code="INVALID_LAYER", phase="input", reason="READ_FAILED",
                                         fieldRole="layer")) from error
        uri = str(path)
        if driver == "GPKG":
            uri += "|layername=" + row["layerName"]
        layer = QgsRasterLayer(uri, row["title"], "gdal") if is_raster else QgsVectorLayer(uri, row["title"], "ogr")
        require(layer.isValid(), "INVALID_LAYER", "QGIS could not open the source layer.")
        if not layer.crs().isValid():
            raise DiagnosticRefusal(dict(code="CRS_MISSING", phase="input", reason="INVALID", fieldRole="crs"))
        if layer.extent().isNull():
            raise DiagnosticRefusal(dict(code="INVALID_LAYER", phase="input", reason="EMPTY", fieldRole="layer"))
        if "styleAlias" in row:
            doc, vector, raster = qml_document(inputs / row["styleAlias"])
            require(is_raster == (raster is not None), "INVALID_STYLE", "The QML renderer does not match the source layer kind.")
            if is_raster:
                band_keys = {"singlebandpseudocolor": ("band",), "hillshade": ("band",),
                             "multibandcolor": ("redBand", "greenBand", "blueBand")}[raster.get("type")]
                require(all((raster.get(key) or "").isdigit() and 1 <= int(raster.get(key)) <= layer.bandCount() for key in band_keys),
                        "INVALID_STYLE", "The raster does not contain the QML renderer bands.")
                loaded = layer.readSymbology(doc.documentElement(), "", QgsReadWriteContext(), QgsMapLayer.StyleCategory.Symbology)
                require(loaded and layer.renderer().type() == raster.get("type"),
                        "INVALID_STYLE", "QGIS refused the raster renderer.")
            else:
                geom = doc.documentElement().firstChildElement("layerGeometryType")
                if not geom.isNull() and geom.text() != str(int(layer.geometryType())):
                    families = {"0": "Point", "1": "LineString", "2": "Polygon"}
                    raise DiagnosticRefusal(dict(code="INVALID_STYLE", phase="input", reason="TYPE_MISMATCH",
                                                 fieldRole="geometry", expected=families.get(geom.text(), "Unknown"),
                                                 actual=families.get(str(int(layer.geometryType())), "Unknown")))
                renderer = QgsFeatureRenderer.load(doc.documentElement().firstChildElement("renderer-v2"), QgsReadWriteContext())
                require(renderer is not None and vector is not None, "INVALID_STYLE", "QGIS refused the vector renderer.")
                layer.setRenderer(renderer)
        require(layer.setId("dsh_layer_" + row["id"]), "INVALID_LAYER", "QGIS refused the logical layer ID.")
        project.addMapLayer(layer)
        result[row["id"]] = layer
    return result


def compose(project, spec, layers):
    from qgis.PyQt.QtCore import QPointF
    from qgis.PyQt.QtGui import QFont, QPolygonF
    from qgis.core import (Qgis, QgsCoordinateReferenceSystem, QgsFillSymbol, QgsLayoutItemLabel, QgsLayoutItemLegend,
                           QgsLayoutItemMap, QgsLayoutItemMapOverview, QgsLayoutItemPolygon, QgsLayoutItemScaleBar,
                           QgsLayoutItemShape, QgsLayoutPoint, QgsLayoutSize, QgsPrintLayout, QgsRectangle, QgsTextFormat)

    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    layout.setName("Cartographic layout")
    page = spec["page"]
    layout.pageCollection().pages()[0].setPageSize(QgsLayoutSize(page["width"], page["height"]))
    layout.renderContext().setDpi(page["dpi"])
    fitted = []

    def place(item, name, box, resize=True):
        layout.addLayoutItem(item)
        item.setId(ITEM_PREFIX + name)
        item.attemptMove(QgsLayoutPoint(box["x"], box["y"]))
        if resize:
            item.attemptResize(QgsLayoutSize(box["width"], box["height"]))
        return item

    primary = None
    for frame in spec["frames"]:
        item = place(QgsLayoutItemMap(layout), "map-" + frame["id"], frame)
        crs = QgsCoordinateReferenceSystem(frame["crs"])
        if not crs.isValid():
            raise DiagnosticRefusal(dict(code="UNSUPPORTED_CRS", phase="layout", reason="INVALID", fieldRole="crs"))
        item.setCrs(crs)
        item.setLayers([layers[key] for key in frame["layers"]])
        item.setKeepLayerSet(True)
        item.setFrameEnabled(True)
        item.zoomToExtent(QgsRectangle(*frame["extent"]))
        item.setMapRotation(frame.get("rotation", 0))
        if "grid" in frame:
            grid = item.grid()
            grid.setEnabled(True)
            grid.setIntervalX(frame["grid"]["intervalX"])
            grid.setIntervalY(frame["grid"]["intervalY"])
            grid.setAnnotationEnabled(frame["grid"].get("annotations", False))
        if primary is None:
            primary = item
        else:
            inset = item.extent()
            from qgis.core import QgsCoordinateTransform
            primary_extent = QgsCoordinateTransform(primary.crs(), crs, project).transformBoundingBox(primary.extent())
            require(inset.intersects(primary_extent), "INVALID_LAYOUT", "Each inset must intersect the primary map extent.")
            overview = QgsLayoutItemMapOverview("Primary map extent", item)
            overview.setFrameSymbol(QgsFillSymbol.createSimple({"style": "no", "outline_color": "#c72528", "outline_width": "0.55"}))
            overview.setLinkedMap(primary)
            item.overviews().addOverview(overview)
    for name in ("title", "metadata"):
        if name in spec:
            row = spec[name]
            item = QgsLayoutItemLabel(layout)
            item.setText(row["text"])
            style = QgsTextFormat()
            style.setFont(QFont("DejaVu Sans", -1, QFont.Bold if name == "title" else QFont.Normal))
            style.setSize(row["fontSize"])
            style.setSizeUnit(Qgis.RenderUnit.Points)
            item.setTextFormat(style)
            place(item, name, row)
            size = item.sizeForText()
            require(size.width() <= row["width"] and size.height() <= row["height"],
                    "INVALID_LAYOUT", "Reserve more space for the title or metadata text.")
    if "legend" in spec:
        row = spec["legend"]
        item = QgsLayoutItemLegend(layout)
        item.setTitle(row["title"])
        item.setLinkedMap(primary)
        item.setAutoUpdateModel(False)
        tree = item.model().rootGroup()
        tree.removeAllChildren()
        for key in spec["frames"][0]["layers"]:
            tree.addLayer(layers[key])
        place(item, "legend", row, resize=False)
        item.adjustBoxSize()
        fitted.append((item, row))
    if "scaleBar" in spec:
        if primary.crs().isGeographic():
            raise DiagnosticRefusal(dict(code="CRS_GEOGRAPHIC_UNSUPPORTED", phase="layout", reason="MISMATCH",
                                         fieldRole="crs", expected="Projected", actual="Geographic"))
        if primary.crs().mapUnits() != Qgis.DistanceUnit.Meters:
            raise DiagnosticRefusal(dict(code="UNSUPPORTED_CRS", phase="layout", reason="UNSUPPORTED", fieldRole="crs"))
        row = spec["scaleBar"]
        item = QgsLayoutItemScaleBar(layout)
        item.setStyle("Single Box")
        item.setLinkedMap(primary)
        item.applyDefaultSize(Qgis.DistanceUnit.Meters)
        item.setUnits(Qgis.DistanceUnit.Meters)
        item.setUnitLabel("m")
        item.setHeight(2)
        place(item, "scaleBar", row, resize=False)
        item.refresh()
        fitted.append((item, row))
    if "northArrow" in spec:
        row = spec["northArrow"]
        size = min(row["height"], row["width"]) / 2
        mid_x, mid_y = row["x"] + row["width"] / 2, row["y"] + row["height"] / 2
        angle = math.radians(primary.mapRotation())
        polygon = QPolygonF([QPointF(mid_x + x * math.cos(angle) - y * math.sin(angle), mid_y + x * math.sin(angle) + y * math.cos(angle))
                             for x, y in ((0, -size), (size / 2, size), (0, size / 2), (-size / 2, size))])
        item = QgsLayoutItemPolygon(polygon, layout)
        item.setId(ITEM_PREFIX + "northArrow")
        item.setSymbol(QgsFillSymbol.createSimple({"color": "#181818", "outline_style": "no"}))
        layout.addLayoutItem(item)
    if "neatline" in spec:
        item = QgsLayoutItemShape(layout)
        item.setShapeType(QgsLayoutItemShape.Rectangle)
        item.setSymbol(QgsFillSymbol.createSimple({"style": "no", "outline_color": "#282828", "outline_width": "0.3"}))
        place(item, "neatline", spec["neatline"])
    return layout, fitted


def export_qpt(layout, spec):
    """Export native QGIS items and the portable spec, with all staged source paths removed."""
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import QgsReadWriteContext
    document = QDomDocument()
    document.appendChild(layout.writeXml(document, QgsReadWriteContext()))
    root = ET.fromstring(bytes(document.toByteArray(2)))
    for node in root.iter():
        for key in ("source", "sourceUri", "dataSource"):
            if key in node.attrib:
                node.set(key, "")
    metadata = ET.SubElement(root, SPEC_TAG, {"version": "1"})
    metadata.text = json.dumps(spec, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(",", ":"))
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def render(request, inputs, output):
    """Render PNG and QPT, checking both files before returning quantified readback."""
    rows = request["layers"]
    layer_ids = {row["id"] for row in rows}
    spec = parse_qpt(inputs / "template.qpt", layer_ids) if request["import"] else validate_spec(request["spec"], layer_ids)
    with TemporaryDirectory(prefix="gis-layout-", dir="/tmp") as scratch:
        app = configure_qgis(Path(scratch), request["qgisPrefix"], request["qgisVersion"])
        try:
            return render_reply(render_with_qgis, spec, rows, inputs, output, layer_ids)
        finally:
            app.exitQgis()


def render_with_qgis(spec, rows, inputs, output, layer_ids):
    from qgis.PyQt.QtGui import QImageReader
    from qgis.core import QgsLayoutExporter, QgsProject

    project = QgsProject()
    project.setEllipsoid("NONE")
    layers = load_layers(rows, inputs, project)
    layout, fitted = compose(project, spec, layers)
    png = output / "layout.png"
    settings = QgsLayoutExporter.ImageExportSettings()
    settings.dpi = spec["page"]["dpi"]
    settings.exportMetadata = False
    settings.generateWorldFile = False
    require_export_success(QgsLayoutExporter(layout).exportToImage(str(png), settings))
    for item, box in fitted:
        require_fitted_size(item, box)
    reader = QImageReader(str(png), b"png")
    image = reader.read()
    width, height = image.width(), image.height()
    page = spec["page"]
    require(not image.isNull() and abs(width - page["width"] * page["dpi"] / 25.4) <= 1
            and abs(height - page["height"] * page["dpi"] / 25.4) <= 1,
            "OUTPUT_QC_FAILED", "PNG readback dimensions differ from the layout.")
    qpt = output / "layout.qpt"
    qpt.write_bytes(export_qpt(layout, spec))
    observed = parse_qpt(qpt, layer_ids)
    require(observed == spec, "OUTPUT_QC_FAILED", "QPT readback differs from the rendered layout.")
    result = {"width": width, "height": height, "frameCount": len(observed["frames"]),
              "insetCount": len(observed["frames"]) - 1}
    del fitted, layout, layers
    project.clear()
    return result


def render_reply(operation, *args):
    """Convert known failures before QGIS unloads the providers."""
    try:
        return operation(*args)
    except WORKER_FAILURES as error:
        return {"success": False, "error": refusal_diagnostic(error, "LAYOUT_FAILED")}


def main():
    inputs = Path("/input")
    result = render_reply(lambda: render(json.loads((inputs / "request.json").read_bytes()), inputs, Path("/output")))
    print(json.dumps(result, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    main()
