"""Write and read back native QGIS renderers and a multi-layer SLD."""

import base64
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from safe_xml import OGC, SLD, XLINK, Refusal, configure_qgis, parse_xml, read_xml, require

OPERATORS = {"eq": ("=", "EqualTo"), "ne": ("!=", "NotEqualTo"), "lt": ("<", "LessThan"),
             "lte": ("<=", "LessThanOrEqualTo"), "gt": (">", "GreaterThan"), "gte": (">=", "GreaterThanOrEqualTo"),
             "null": ("IS", "Null"), "not-null": ("IS NOT", "Null")}
RASTER = {"pseudocolor": "singlebandpseudocolor", "hillshade": "hillshade", "rgb": "multibandcolor"}


def conditions(layer):
    if layer["kind"] == "single":
        return [("", layer["symbol"], [])]
    if layer["kind"] == "categorized":
        return [(row["label"], row["symbol"], [(layer["field"], "eq", row["value"])]) for row in layer["categories"]]
    if layer["kind"] == "rules":
        return [(row["label"], row["symbol"], [(row["filter"]["field"], row["filter"]["operator"], row["filter"]["value"])])
                for row in layer["rules"]]
    field = layer["field"]
    extra = [(field, "ne", layer["nodata"])] if "nodata" in layer else []
    rows = [(row["label"], row["symbol"], [(field, "not-null", None), (field, "gte", row["lower"]),
             (field, "lte" if row["upperInclusive"] else "lt", row["upper"])] + extra) for row in layer["classes"]]
    if "noDataColor" in layer:
        rows.append((layer["noDataLabel"], {"color": layer["noDataColor"]}, [(field, "null", None)]))
    return rows


def make_symbol(geometry, spec, embedded):
    from qgis.core import QgsFillSymbol, QgsLineSymbol, QgsMarkerSymbol, QgsSvgMarkerSymbolLayer
    color, stroke = spec["color"], spec.get("stroke", spec["color"])
    size = str(spec.get("size", 2 if geometry == "point" else 0.35))
    if geometry == "polygon":
        return QgsFillSymbol.createSimple({"color": color, "outline_color": stroke, "outline_width": size})
    if geometry == "line":
        return QgsLineSymbol.createSimple({"line_color": color, "line_width": size})
    symbol = QgsMarkerSymbol.createSimple({"name": "circle", "color": color, "outline_color": stroke, "size": size})
    if "svg" in spec:
        svg = QgsSvgMarkerSymbolLayer.create({"name": embedded[spec["svg"]], "size": size,
                                              "fill": color, "outline": stroke})
        require(svg and symbol.changeSymbolLayer(0, svg), "INVALID_STYLE", "QGIS refused the SVG marker.")
    return symbol


def vector_renderer(layer, embedded):
    from qgis.core import (QgsCategorizedSymbolRenderer, QgsExpression, QgsRendererCategory,
                           QgsRuleBasedRenderer, QgsSingleSymbolRenderer)
    def symbol(spec):
        return make_symbol(layer["geometry"], spec, embedded)
    if layer["kind"] == "single":
        return QgsSingleSymbolRenderer(symbol(layer["symbol"]))
    if layer["kind"] == "categorized":
        return QgsCategorizedSymbolRenderer(QgsExpression.quotedColumnRef(layer["field"]), [
            QgsRendererCategory(row["value"], symbol(row["symbol"]), row["label"]) for row in layer["categories"]
        ])
    # QGIS graduated ranges include their upper endpoint. Rules preserve the
    # statistics package's left-closed bins, including a final singleton.
    root = QgsRuleBasedRenderer.Rule(None)
    for label, spec, predicates in conditions(layer):
        rule = QgsRuleBasedRenderer.Rule(symbol(spec))
        rule.setLabel(label)
        expression = " AND ".join(f"{QgsExpression.quotedColumnRef(field)} {OPERATORS[op][0]} {QgsExpression.quotedValue(value)}"
                                  for field, op, value in predicates)
        require(not QgsExpression(expression).hasParserError(), "INVALID_STYLE", "QGIS refused a literal rule predicate.")
        rule.setFilterExpression(expression)
        root.appendChild(rule)
    return QgsRuleBasedRenderer(root)


def raster_renderer(layer):
    from qgis.PyQt.QtGui import QColor
    from qgis.core import (QgsColorRampShader, QgsHillshadeRenderer, QgsMultiBandColorRenderer,
                           QgsRasterShader, QgsSingleBandPseudoColorRenderer)
    if layer["kind"] == "rgb":
        return QgsMultiBandColorRenderer(None, layer["red"], layer["green"], layer["blue"])
    if layer["kind"] == "hillshade":
        renderer = QgsHillshadeRenderer(None, layer["band"], layer["azimuth"], layer["altitude"])
        renderer.setZFactor(layer["zFactor"])
        return renderer
    low, high = layer["stops"][0]["value"], layer["stops"][-1]["value"]
    mode = {"linear": QgsColorRampShader.Interpolated, "discrete": QgsColorRampShader.Discrete,
            "exact": QgsColorRampShader.Exact}[layer["mode"]]
    ramp = QgsColorRampShader(low, high, None, mode)
    ramp.setColorRampItemList([QgsColorRampShader.ColorRampItem(row["value"], QColor(row["color"]), row["label"])
                              for row in layer["stops"]])
    shader = QgsRasterShader(low, high)
    shader.setRasterShaderFunction(ramp)
    renderer = QgsSingleBandPseudoColorRenderer(None, layer["band"], shader)
    renderer.setClassificationMin(low)
    renderer.setClassificationMax(high)
    return renderer


def qml(layer, embedded, version, digest):
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import QgsReadWriteContext
    doc = QDomDocument()
    root = doc.createElement("qgis")
    root.setAttribute("version", version)
    root.setAttribute("styleCategories", "Symbology")
    root.setAttribute("dshAssetSnapshotDigest", digest)
    doc.appendChild(root)
    if layer["kind"] in RASTER:
        pipe = doc.createElement("pipe")
        root.appendChild(pipe)
        raster_renderer(layer).writeXml(doc, pipe)
    else:
        renderer = vector_renderer(layer, embedded)
        root.appendChild(renderer.save(doc, QgsReadWriteContext()))
        geometry = doc.createElement("layerGeometryType")
        geometry.appendChild(doc.createTextNode(str(["point", "line", "polygon"].index(layer["geometry"]))))
        root.appendChild(geometry)
    return bytes(doc.toByteArray(2))


def element(parent, tag, text=None, attributes=None, ns=SLD):
    node = ET.SubElement(parent, f"{{{ns}}}{tag}", attributes or {})
    if text is not None:
        node.text = str(text).lower() if isinstance(text, bool) else str(text)
    return node


def sld_symbol(rule, geometry, spec, links):
    color, stroke = spec["color"], spec.get("stroke", spec["color"])
    size = spec.get("size", 2 if geometry == "point" else 0.35) * (90.714285714 / 25.4)
    target = element(rule, geometry.capitalize() + "Symbolizer")
    if geometry == "point":
        graphic = element(target, "Graphic")
        if "svg" in spec:
            external = element(graphic, "ExternalGraphic")
            element(external, "OnlineResource", attributes={f"{{{XLINK}}}type": "simple", f"{{{XLINK}}}href": links[spec["svg"]]})
            element(external, "Format", "image/svg+xml")
            element(graphic, "Size", size)
            return
        target = element(graphic, "Mark")
        element(target, "WellKnownName", "circle")
    if geometry != "line":
        element(element(target, "Fill"), "CssParameter", color, {"name": "fill"})
    line = element(target, "Stroke")
    element(line, "CssParameter", color if geometry == "line" else stroke, {"name": "stroke"})
    element(line, "CssParameter", size if geometry != "point" else 1, {"name": "stroke-width"})
    if geometry == "point":
        element(graphic, "Size", size)


def sld_raster(rule, layer):
    target = element(rule, "RasterSymbolizer")
    selection = element(target, "ChannelSelection")
    if layer["kind"] == "rgb":
        for color in ("red", "green", "blue"):
            element(element(selection, color.title() + "Channel"), "SourceChannelName", layer[color])
    else:
        element(element(selection, "GrayChannel"), "SourceChannelName", layer["band"])
    if layer["kind"] == "pseudocolor":
        mode = {"linear": "ramp", "discrete": "intervals", "exact": "values"}[layer["mode"]]
        ramp = element(target, "ColorMap", attributes={"type": mode})
        for stop in layer["stops"]:
            element(ramp, "ColorMapEntry", attributes={"color": stop["color"], "quantity": str(stop["value"]), "label": stop["label"]})
    if layer["kind"] == "hillshade":
        relief = element(target, "ShadedRelief")
        element(relief, "BrightnessOnly", False)
        element(relief, "ReliefFactor", layer["zFactor"])
        # Standard SLD has no illumination-angle fields.
        for key in ("azimuth", "altitude"):
            element(target, "VendorOption", layer[key], {"name": key})


def sld(layers, links, digest):
    ET.register_namespace("", SLD)
    ET.register_namespace("ogc", OGC)
    ET.register_namespace("xlink", XLINK)
    root = ET.Element(f"{{{SLD}}}StyledLayerDescriptor", {"version": "1.0.0"})
    for layer in layers:
        named = element(root, "NamedLayer")
        element(named, "Name", layer["id"])
        style = element(named, "UserStyle")
        element(style, "Abstract", "Asset snapshot SHA-256: " + digest)
        fts = element(style, "FeatureTypeStyle")
        if layer["kind"] in RASTER:
            sld_raster(element(fts, "Rule"), layer)
            continue
        for label, spec, predicates in conditions(layer):
            rule = element(fts, "Rule")
            if label:
                element(rule, "Title", label)
            if predicates:
                parent = element(rule, "Filter", ns=OGC)
                if len(predicates) > 1:
                    parent = element(parent, "And", ns=OGC)
                for field, op, value in predicates:
                    target = element(parent, "Not", ns=OGC) if op == "not-null" else parent
                    comparison = element(target, "PropertyIs" + OPERATORS[op][1], ns=OGC)
                    element(comparison, "PropertyName", field, ns=OGC)
                    if value is not None:
                        element(comparison, "Literal", value, ns=OGC)
            sld_symbol(rule, layer["geometry"], spec, links)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def inspect_style(root, kind):
    """Check supported style structures and count native renderers or named SLD layers."""
    if kind == "qml":
        vector = root.findall("renderer-v2")
        raster = root.findall("./pipe/rasterrenderer")
        require(len(vector) + len(raster) == 1, "INVALID_STYLE", "Expected one QGIS vector or raster renderer.")
        renderer = (vector or raster)[0]
        accepted = {"singleSymbol", "categorizedSymbol", "graduatedSymbol", "RuleRenderer"} if vector else RASTER.values()
        require(renderer.get("type") in accepted, "INVALID_STYLE", "Unsupported QGIS renderer.")
        result = {"format": kind, "layerCount": 1, "renderers": [renderer.get("type")]}
        digest = root.get("dshAssetSnapshotDigest")
        if digest is not None:
            require(len(digest) == 64 and all(c in "0123456789abcdef" for c in digest),
                    "INVALID_STYLE", "Invalid QML asset snapshot digest.")
            result["assetSnapshotDigest"] = digest
        return result
    named = root.findall(f"{{{SLD}}}NamedLayer")
    require(root.get("version") == "1.0.0" and 1 <= len(named) <= 32, "INVALID_STYLE", "Expected SLD 1.0 with named layers.")
    valid = {f"{{{SLD}}}{geom}Symbolizer" for geom in ("Point", "Line", "Polygon", "Raster")}
    names, digests = [], set()
    for layer in named:
        name = layer.findtext(f"{{{SLD}}}Name")
        rules = layer.findall(f"./{{{SLD}}}UserStyle/{{{SLD}}}FeatureTypeStyle/{{{SLD}}}Rule")
        require(name and len(name) <= 128 and rules and all(any(node.tag in valid for node in rule) for rule in rules),
                "INVALID_STYLE", "Each named layer needs a name and explicit vector or raster symbolizers.")
        names.append(name)
        marker = "Asset snapshot SHA-256: "
        abstract = layer.findtext(f"./{{{SLD}}}UserStyle/{{{SLD}}}Abstract", "")
        if abstract.startswith(marker):
            digest = abstract[len(marker):]
            require(len(digest) == 64 and all(c in "0123456789abcdef" for c in digest), "INVALID_STYLE", "Invalid SLD asset snapshot digest.")
            digests.add(digest)
    require(len(names) == len(set(names)), "INVALID_STYLE", "SLD layer names must be distinct.")
    require(len(digests) <= 1, "INVALID_STYLE", "SLD layers reference different asset snapshots.")
    result = {"format": kind, "layerCount": len(named), "renderers": names}
    if digests:
        result["assetSnapshotDigest"] = next(iter(digests))
    return result


def run(request, inputs, output):
    """Handle an inspect or export request on frozen files."""
    if request["operation"] == "inspect":
        kind = request["format"]
        return inspect_style(read_xml(inputs / "style.xml", kind), kind)
    frozen, embedded, links = [], {}, {}
    for asset in request["assets"]:
        builtin = request["builtins"].get(asset["filename"])
        data = builtin.encode("utf-8") if builtin is not None else (inputs / asset["filename"]).read_bytes()
        require(len(data) == asset["bytes"] and hashlib.sha256(data).hexdigest() == asset["sha256"],
                "ASSET_SNAPSHOT_DRIFT", "The frozen SVG differs from the selected asset snapshot.")
        parse_xml(data, "svg")
        frozen.append((asset["filename"], data))
        embedded[asset["id"]] = "base64:" + base64.b64encode(data).decode("ascii")
        links[asset["id"]] = asset["filename"]
    with TemporaryDirectory(prefix="gis-style-", dir="/tmp") as scratch:
        app = configure_qgis(Path(scratch), request["qgisPrefix"], request["qgisVersion"])
        layers = request["layers"]
        for layer in layers:
            data = qml(layer, embedded, request["qgisVersion"], request["assetSnapshotDigest"])
            inspect_style(parse_xml(data, "qml"), "qml")
            (output / (layer["id"] + ".qml")).write_bytes(data)
        data = sld(layers, links, request["assetSnapshotDigest"])
        inspection = inspect_style(parse_xml(data, "sld"), "sld")
        (output / "style.sld").write_bytes(data)
        for filename, bytes_ in frozen:
            (output / filename).write_bytes(bytes_)
        app.exitQgis()
        del app
    return inspection


REFUSAL_DIAGNOSTICS = {
    "INVALID_STYLE": ("INVALID_STYLE", "input", "INVALID"),
    "INVALID_XML": ("INVALID_STYLE", "input", "INVALID"),
    "UNSAFE_XML": ("INVALID_STYLE", "input", "INVALID"),
    "ASSET_SNAPSHOT_DRIFT": ("INVALID_INPUT", "input", "MISMATCH"),
    "VERSION": ("BACKEND_UNAVAILABLE", "preflight", "UNAVAILABLE"),
}


def failure_diagnostic(error):
    """Map a worker exception to the Host's closed diagnostic fields."""
    fallback = ("STYLE_FAILED", "execute", "FAILED")
    if isinstance(error, Refusal):
        fields = REFUSAL_DIAGNOSTICS.get(error.code, fallback)
    elif isinstance(error, ImportError):
        fields = ("BACKEND_UNAVAILABLE", "preflight", "UNAVAILABLE")
    elif isinstance(error, (MemoryError, OverflowError)):
        fields = ("RESOURCE_LIMIT", "execute", "LIMIT_EXCEEDED")
    elif isinstance(error, FileNotFoundError):
        fields = ("INVALID_INPUT", "input", "MISSING")
    elif isinstance(error, (json.JSONDecodeError, UnicodeDecodeError)):
        fields = ("INVALID_INPUT", "input", "INVALID")
    else:
        fields = fallback
    code, phase, reason = fields
    return dict(code=code, phase=phase, reason=reason)


def main():
    """Write one success or closed failure reply for the current job."""
    try:
        inputs = Path("/input")
        result = run(json.loads((inputs / "request.json").read_bytes()), inputs, Path("/output"))
        reply = json.dumps(result, ensure_ascii=True, allow_nan=False)
    except Exception as error:
        reply = json.dumps({"success": False, "error": failure_diagnostic(error)})
    print(reply)


if __name__ == "__main__":
    main()
