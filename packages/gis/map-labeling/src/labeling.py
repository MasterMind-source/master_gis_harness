"""Portable labeling profiles and native PAL settings for frozen vector layers."""

import json
import re
from xml.etree import ElementTree as ET
from xml.parsers import expat

from safe_xml import Refusal, parse_xml, require

PROFILE = "DshLabelingSpec"
COLOR = re.compile(r"#[0-9a-fA-F]{6}")
CJK_FAMILIES = ("Noto Sans CJK SC", "Noto Sans CJK TC", "Noto Sans CJK JP", "Noto Sans CJK KR",
                "Source Han Sans SC", "Microsoft YaHei", "PingFang SC", "WenQuanYi Zen Hei", "Droid Sans Fallback")
SANS_FAMILIES = ("Noto Sans", "DejaVu Sans", "Liberation Sans", "Sans Serif")


def literal_expression(text, field_names, *, concatenate=False):
    """Allow attribute expressions containing literals, comparisons and optional concatenation."""
    from qgis.core import (QgsExpression, QgsExpressionNodeBinaryOperator, QgsExpressionNodeColumnRef,
                           QgsExpressionNodeLiteral, QgsExpressionNodeUnaryOperator)

    require(isinstance(text, str) and 0 < len(text) <= 1024, "INVALID_EXPRESSION", "Use a bounded attribute expression.")
    binary = QgsExpressionNodeBinaryOperator
    allowed = {binary.boAnd, binary.boOr, binary.boEQ, binary.boNE, binary.boLT, binary.boLE, binary.boGT,
               binary.boGE, binary.boIs, binary.boIsNot}
    if concatenate:
        allowed.add(binary.boConcat)

    def check(node, depth):
        if depth > 24:
            return False
        if isinstance(node, QgsExpressionNodeColumnRef):
            return node.name() in field_names
        if isinstance(node, QgsExpressionNodeLiteral):
            return True
        if isinstance(node, QgsExpressionNodeBinaryOperator):
            return node.op() in allowed and check(node.opLeft(), depth + 1) and check(node.opRight(), depth + 1)
        unary = QgsExpressionNodeUnaryOperator
        return isinstance(node, unary) and node.op() in {unary.uoNot, unary.uoMinus} and check(node.operand(), depth + 1)

    expression = QgsExpression(text)
    require(not expression.hasParserError() and check(expression.rootNode(), 0), "INVALID_EXPRESSION",
            "Use comparisons of local attributes and literals. Page names also support concatenation.")
    return expression


def real(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def printable(value, length):
    return isinstance(value, str) and 0 < len(value) <= length and bool(value.strip()) and value.isprintable()


def color(value):
    return isinstance(value, str) and COLOR.fullmatch(value) is not None


def fields(row, required, optional=()):
    require(isinstance(row, dict) and required <= row.keys() <= required | set(optional),
            "INVALID_LABELING", "The labeling profile has missing or unexpected fields.")


def is_cjk(char):
    code = ord(char)
    return (0x2E80 <= code <= 0x9FFF or 0xAC00 <= code <= 0xD7FF or 0xF900 <= code <= 0xFAFF
            or 0x20000 <= code <= 0x323AF or 0xFF00 <= code <= 0xFFEF)


def label_fonts(preferred):
    """Resolve the ordered font chain against installed families before asking Qt to shape text."""
    from qgis.PyQt.QtGui import QFont, QFontDatabase

    installed = {family.casefold(): family for family in QFontDatabase().families()}
    fonts = list(dict.fromkeys(installed[key] for family in (*preferred, *CJK_FAMILIES, *SANS_FAMILIES)
                              if (key := family.casefold()) in installed))
    require(fonts, "FONT_UNAVAILABLE", "Install a CJK or sans-serif font in the PyQGIS runtime.")
    font = QFont()
    font.setFamilies(fonts)
    return font


def validate_label_style(style, layer):
    from qgis.core import Qgis

    fields(style, {"field", "placement", "priority", "spacingMm", "sizePt", "color"},
           {"distanceMm", "repeatMm", "fonts", "halo", "wrap", "background", "callout"})
    placements = {
        Qgis.GeometryType.Point: {"point"}, Qgis.GeometryType.Line: {"line", "curved"},
        Qgis.GeometryType.Polygon: {"polygon"},
    }
    placement = style["placement"]
    require(isinstance(placement, str) and placement in placements.get(layer.geometryType(), ())
            and printable(style["field"], 128) and style["field"] in layer.fields().names(),
            "INVALID_LABELING", "Choose an existing attribute and placement matching the geometry.")
    require(real(style["priority"], 0, 10) and real(style["spacingMm"], 0, 20) and real(style["sizePt"], 4, 72)
            and real(style.get("distanceMm", 0), 0, 30) and real(style.get("repeatMm", 0), 0, 500)
            and color(style["color"]), "INVALID_LABELING", "Use bounded placement distances, text size and #RRGGBB color.")
    require(not style.get("repeatMm") or placement in {"line", "curved"}, "INVALID_LABELING",
            "Repeat distance is available along lines.")
    fonts = style.get("fonts", [])
    require(isinstance(fonts, list) and len(fonts) <= 8 and all(printable(font, 120) for font in fonts),
            "INVALID_LABELING", "Supply at most eight printable preferred font families.")
    if "wrap" in style:
        require(isinstance(style["wrap"], str) and len(style["wrap"]) == 1 and style["wrap"].isprintable()
                and placement != "curved", "INVALID_LABELING", "Use a printable wrap character on straight labels.")
    for key in ("halo", "background", "callout"):
        if key in style:
            fields(style[key], {"color", "widthMm"})
            require(color(style[key]["color"]) and real(style[key]["widthMm"], 0.05, 10),
                    "INVALID_LABELING", "Paint requires a #RRGGBB color and a positive width of at most 10 mm.")
    if placement == "curved":
        require("background" not in style and "callout" not in style, "INVALID_LABELING",
                "Use backgrounds and callouts on straight labels.")


def pal_settings(style, weight):
    from qgis.PyQt.QtCore import QSizeF
    from qgis.PyQt.QtGui import QColor
    from qgis.core import (Qgis, QgsLineSymbol, QgsPalLayerSettings, QgsSimpleLineCallout,
                           QgsTextBackgroundSettings, QgsTextBufferSettings, QgsTextFormat)

    settings = QgsPalLayerSettings()
    obstacles = settings.obstacleSettings()
    obstacles.setIsObstacle(weight > 0)
    obstacles.setFactor(weight)
    settings.setObstacleSettings(obstacles)
    settings.drawLabels = style is not None
    if style is None:
        return settings

    mm = Qgis.RenderUnit.Millimeters
    settings.fieldName = style["field"]
    settings.placement = {
        "point": Qgis.LabelPlacement.OrderedPositionsAroundPoint, "line": Qgis.LabelPlacement.Line,
        "curved": Qgis.LabelPlacement.Curved, "polygon": Qgis.LabelPlacement.Horizontal,
    }[style["placement"]]
    settings.priority = style["priority"]
    settings.dist = style.get("distanceMm", 0)
    settings.distUnits = mm
    settings.repeatDistance = style.get("repeatMm", 0)
    settings.repeatDistanceUnit = mm
    settings.wrapChar = style.get("wrap", "")
    placement = settings.placementSettings()
    placement.setOverlapHandling(Qgis.LabelOverlapHandling.PreventOverlap)
    placement.setAllowDegradedPlacement(False)
    settings.setPlacementSettings(placement)

    style_format = QgsTextFormat()
    font = label_fonts(style.get("fonts", []))
    style_format.setFont(font)
    style_format.setFamilies(font.families())
    style_format.setSize(style["sizePt"])
    style_format.setSizeUnit(Qgis.RenderUnit.Points)
    style_format.setColor(QColor(style["color"]))
    if halo := style.get("halo"):
        buffer = QgsTextBufferSettings()
        buffer.setEnabled(True)
        buffer.setColor(QColor(halo["color"]))
        buffer.setSize(halo["widthMm"])
        buffer.setSizeUnit(mm)
        style_format.setBuffer(buffer)
    if background := style.get("background"):
        shape = QgsTextBackgroundSettings()
        shape.setEnabled(True)
        shape.setType(QgsTextBackgroundSettings.ShapeRectangle)
        shape.setSizeType(QgsTextBackgroundSettings.SizeBuffer)
        shape.setSize(QSizeF(background["widthMm"], background["widthMm"]))
        shape.setSizeUnit(mm)
        shape.setFillColor(QColor(background["color"]))
        shape.setStrokeWidth(0)
        style_format.setBackground(shape)
    if paint := style.get("callout"):
        callout = QgsSimpleLineCallout()
        callout.setEnabled(True)
        callout.setLineSymbol(QgsLineSymbol.createSimple({"line_color": paint["color"], "line_width": str(paint["widthMm"])}))
        settings.setCallout(callout)

    extra = max(style.get("halo", {}).get("widthMm", 0), style.get("background", {}).get("widthMm", 0))
    thinning = settings.thinningSettings()
    thinning.setLabelMarginDistance(style["spacingMm"] + extra)
    thinning.setLabelMarginDistanceUnit(mm)
    settings.setThinningSettings(thinning)
    settings.setFormat(style_format)
    return settings


def create_labeling(layer, spec):
    """Build native settings using only the validated declarative profile."""
    from qgis.core import QgsRuleBasedLabeling, QgsVectorLayer, QgsVectorLayerSimpleLabeling

    require(isinstance(layer, QgsVectorLayer), "INVALID_LABELING", "Bind labeling settings to a vector layer.")
    fields(spec, {"obstacleWeight"}, {"labels", "rules"})
    weight = spec["obstacleWeight"]
    require(real(weight, 0, 2) and not {"labels", "rules"} <= spec.keys(), "INVALID_LABELING",
            "Use an obstacle weight from 0 to 2 and one label style or a rule list.")
    if "rules" not in spec:
        style = spec.get("labels")
        if "labels" in spec:
            validate_label_style(style, layer)
        return QgsVectorLayerSimpleLabeling(pal_settings(style, weight))

    rules = spec["rules"]
    require(isinstance(rules, list) and 1 <= len(rules) <= 16, "INVALID_LABELING", "Use 1 to 16 labeling rules.")
    root = QgsRuleBasedLabeling.Rule(None)
    for index, row in enumerate(rules):
        require(isinstance(row, dict) and "filter" in row, "INVALID_LABELING", "Each rule requires a filter.")
        condition = row["filter"]
        if condition == "ELSE":
            require(index == len(rules) - 1, "INVALID_LABELING", "Place ELSE after all other rules.")
        else:
            literal_expression(condition, layer.fields().names())
        style = {key: value for key, value in row.items() if key != "filter"}
        validate_label_style(style, layer)
        root.appendChild(QgsRuleBasedLabeling.Rule(pal_settings(style, weight), 0, 0, condition))
    return QgsRuleBasedLabeling(root)


def encode_profile(layer, spec, native):
    """Serialize the labeling category and the portable settings in a native QGIS QML document."""
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import Qgis, QgsReadWriteContext

    document = QDomDocument()
    document.appendChild(native.save(document, QgsReadWriteContext()))
    content = ET.fromstring(bytes(document.toByteArray(0)))
    root = ET.Element("qgis", {"version": Qgis.QGIS_VERSION, "styleCategories": "Labeling", "labelsEnabled": "1"})
    root.append(content)
    flags = ET.SubElement(root, PROFILE, {"version": "1", "geometry": str(int(layer.geometryType()))})
    flags.text = json.dumps(spec, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def read_label_xml(path):
    """Validate QML and the single XML-valued option used by QGIS simple callouts."""
    limit = 4 * 2**20
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
    require(0 < len(content) <= limit, "UNSAFE_XML", "XML exceeds its byte limit.")

    def refuse(*_):
        raise Refusal("UNSAFE_XML", "XML contains a forbidden declaration, reference or element.")

    tree = ET.TreeBuilder()
    parser = expat.ParserCreate("UTF-8")
    parser.StartDoctypeDeclHandler = refuse
    parser.EntityDeclHandler = refuse
    parser.ExternalEntityRefHandler = refuse
    parser.ProcessingInstructionHandler = refuse
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    parser.XmlDeclHandler = lambda version, encoding, _: (
        refuse() if version != "1.0" or encoding and encoding.lower() != "utf-8" else None
    )
    depth = count = 0

    def start(tag, attributes):
        nonlocal depth, count
        depth += 1
        count += 1
        if depth > 96 or count > 40000:
            refuse()
        tree.start(tag, attributes)

    def end(tag):
        nonlocal depth
        tree.end(tag)
        depth -= 1

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = tree.data
    try:
        content.decode("utf-8", "strict")
        parser.Parse(content, True)
        root = tree.close()
    except (UnicodeError, expat.ExpatError, ET.ParseError) as error:
        raise Refusal("UNSAFE_XML", "Expected well-formed UTF-8 labeling XML without a DTD.") from error

    # Match only the native callout option before applying the common XML policy.
    callouts = []
    for node in root.findall(".//callout//Option[@name='lineSymbol']"):
        nested = node.get("value", "")
        require(node.get("type") == "QString" and len(nested) <= 16000,
                "UNSAFE_XML", "Expected a bounded simple line symbol.")
        wrapper = parse_xml(("<qgis>" + nested + "</qgis>").encode("utf-8"), "qml")
        layers = wrapper.findall("./symbol/layer")
        require(len(wrapper) == 1 and wrapper[0].tag == "symbol" and wrapper[0].get("type") == "line"
                and len(layers) == 1 and layers[0].get("class") == "SimpleLine",
                "UNSAFE_XML", "Expected a single static simple line symbol.")
        callouts.append((node, nested))
        node.set("value", "")
    parse_xml(ET.tostring(root, encoding="utf-8"), "qml")
    for node, nested in callouts:
        node.set("value", nested)
    return root

def read_profile(path, layer):
    """Check QML as static XML and import only its portable data profile."""
    from qgis.core import QgsVectorLayer

    root = read_label_xml(path)
    require(isinstance(layer, QgsVectorLayer), "INVALID_LABELING", "Bind labeling QML to a vector layer.")
    require(root.get("styleCategories") == "Labeling" and root.get("labelsEnabled") == "1"
            and [node.tag for node in root] == ["labeling", PROFILE],
            "INVALID_LABELING", "Use labeling-only QML exported by map.labeling.render.")
    native, profile = root
    require(profile.get("version") == "1" and profile.get("geometry") == str(int(layer.geometryType()))
            and profile.text is not None and not len(profile), "INVALID_LABELING", "Use matching geometry and a version 1 profile.")
    try:
        spec = json.loads(profile.text)
    except (ValueError, RecursionError) as error:
        raise Refusal("INVALID_LABELING", "The portable labeling profile has invalid data.") from error
    compiled = create_labeling(layer, spec)
    require(native.get("type") == compiled.type(), "INVALID_LABELING", "The native labeling type differs from the profile.")
    return spec, compiled


def apply_labels(rows, layers, inputs):
    """Attach portable labeling QML to the corresponding atlas layers."""
    for row in rows:
        if alias := row.get("labelingAlias"):
            layer = layers[row["id"]]
            _, native = read_profile(inputs / alias, layer)
            layer.setLabeling(native)
            layer.setLabelsEnabled(True)
