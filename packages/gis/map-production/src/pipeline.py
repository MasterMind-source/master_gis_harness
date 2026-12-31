"""Compose read-back styles, labeling and layouts from one frozen cartography job."""

import base64
import hashlib
import json
import math
from pathlib import Path
import re
from shutil import copyfile
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
import atlas_worker
from files import Refusal as LayerRefusal
from label_worker import export_labels, measure_positions
from print_worker import (COMPONENTS, ITEM_PREFIX, SPEC_TAG, WORKER_FAILURES, DiagnosticRefusal, compose, export_qpt,
                          load_layers, parse_qpt, refusal_diagnostic, require_export_success, require_fitted_size,
                          validate_spec)
from safe_xml import URI, Refusal, configure_qgis, parse_xml, read_xml, require
from style_worker import inspect_style, make_symbol, qml, sld
from symbol_worker import SymbolError, encode, prepare_symbols

MAX_QA_ROUNDS = 3
QA_PADDING_MM = (1, 2)
ATLAS_QA_PNG = "atlas-preview.png"
MAX_ATLAS_QA_BYTES = 128 * 1024
MAX_SELECTION_DETAIL_FEATURES = 32
DEFAULT_SELECTION_DETAIL_FEATURES = 8
LAYOUT_NAME = "layout.qpt"
BASELINE_LAYOUT_NAME = "baseline.qpt"
BASELINE_UUID = "gis/baseline-uuid"
LAYOUT_REVISION_NAME = "layout-revision.json"


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def studio_digest(path, layer):
    """Match Studio's dataset and provider descriptor for the opened layer."""
    from qgis.core import QgsVectorLayer

    descriptor = [sha(path), layer.providerType(), layer.source().partition("|")[2],
                  layer.subsetString() if isinstance(layer, QgsVectorLayer) else "", layer.crs().authid()]
    return hashlib.sha256(json.dumps(descriptor).encode()).hexdigest()


def selection_feature_limit(request):
    policy = request.get("selectionPolicy", {})
    require(isinstance(policy, dict), "INVALID_SELECTION", "Use a selectionPolicy object.")
    limit = policy.get("maxDetailFeatures", DEFAULT_SELECTION_DETAIL_FEATURES)
    require(type(limit) is int and 1 <= limit <= MAX_SELECTION_DETAIL_FEATURES,
            "INVALID_SELECTION", "Use an integer maxDetailFeatures from 1 to 32.")
    return limit


def selected_ids(binding, change, digest, exists, limit=DEFAULT_SELECTION_DETAIL_FEATURES):
    """Reject stale identity or FIDs before changing the renderer."""
    selection = change["selection"]
    snapshot = binding.get("snapshot")
    require(snapshot and snapshot == {key: selection[key] for key in ("revision", "layerId", "dataDigest")}
            and digest == snapshot["dataDigest"], "SELECTION_DRIFT", "The frozen target layer differs from the click-back selection.")
    fids = [str(value) for value in selection.get("fids", [selection["fid"]])]
    require(1 <= len(fids) <= limit and len(set(fids)) == len(fids) and str(selection["fid"]) in fids
            and all(re.fullmatch(r"0|-?[1-9][0-9]{0,18}", fid) and -(2**63) <= int(fid) < 2**63 for fid in fids)
            and sorted(fids, key=int) == change["fids"] and all(exists(int(fid)) for fid in fids),
            "INVALID_SELECTION", "One or more selected FIDs are absent from the frozen vector layer.")
    return sorted(fids, key=int)


def apply_tweaks(changes, rows, layers, inputs, output, version, asset_digest, selection_limit):
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import (QgsExpression, QgsFeatureRenderer, QgsReadWriteContext, QgsRuleBasedRenderer,
                           QgsSingleSymbolRenderer, QgsVectorLayer)

    bindings = {row["id"]: row for row in rows}
    applied = []
    for change in changes:
        target = change["target"]
        layer, row = layers[target], bindings[target]
        require(isinstance(layer, QgsVectorLayer), "INVALID_SELECTION", "Apply click-back styles to a vector layer.")
        fids = selected_ids(row, change, studio_digest(inputs / row["alias"], layer),
                            lambda fid: layer.getFeature(fid).isValid(), selection_limit)
        geometry = int(layer.geometryType())
        require(0 <= geometry <= 2, "INVALID_STYLE", "The selected layer needs point, line or polygon geometry.")
        symbol = make_symbol(["point", "line", "polygon"][geometry], change["symbol"], {})
        if change["mode"] == "layer":
            renderer = QgsSingleSymbolRenderer(symbol)
        else:
            original = QgsRuleBasedRenderer.convertFromRenderer(layer.renderer(), layer)
            require(original is not None, "INVALID_STYLE", "QGIS could not preserve the original vector renderer.")
            condition = "$id IN (" + ",".join(fids) + ")"
            require(not QgsExpression(condition).hasParserError(), "INVALID_SELECTION", "QGIS refused the feature IDs.")
            base = original.rootRule().clone()
            base.setFilterExpression("NOT (" + condition + ")")
            highlight = QgsRuleBasedRenderer.Rule(symbol)
            highlight.setLabel("Selected features")
            highlight.setFilterExpression(condition)
            root_rule = QgsRuleBasedRenderer.Rule(None)
            root_rule.appendChild(base)
            root_rule.appendChild(highlight)
            renderer = QgsRuleBasedRenderer(root_rule)

        doc = QDomDocument()
        root = doc.createElement("qgis")
        root.setAttribute("version", version)
        root.setAttribute("styleCategories", "Symbology")
        root.setAttribute("dshAssetSnapshotDigest", asset_digest)
        doc.appendChild(root)
        root.appendChild(renderer.save(doc, QgsReadWriteContext()))
        data = bytes(doc.toByteArray(2))
        inspect_style(parse_xml(data, "qml"), "qml")
        checked = QDomDocument()
        require(checked.setContent(data)[0], "OUTPUT_QC_FAILED", "Qt could not read the click-back style.")
        decoded = QgsFeatureRenderer.load(checked.documentElement().firstChildElement("renderer-v2"), QgsReadWriteContext())
        require(decoded is not None and decoded.type() == renderer.type(),
                "OUTPUT_QC_FAILED", "QGIS could not recover the click-back style.")
        (output / ("tweak-" + target + ".qml")).write_bytes(data)
        layer.setRenderer(decoded)
        applied.append({**row["snapshot"], "target": target, "mode": change["mode"],
                        "fid": str(change["selection"]["fid"]), "fids": fids})
    return applied


def portable_qml(xml):
    # QGIS 3.44 also writes a collection name inside the SVG layer metadata.
    for node in xml.findall(".//layer[@class='SvgMarker']/data_defined_properties/Option"):
        for entry in node.findall("Option[@name='name'][@value='']"):
            node.remove(entry)
    return ET.tostring(xml, encoding="utf-8")


def export_styles(request, rows, inputs, output, scratch):
    assets = scratch / "assets"
    assets.mkdir()
    selectors = request["symbols"]
    digest = request["assetSnapshotDigest"]
    profile = json.loads(Path(__file__).with_name("backend-profile.json").read_bytes())
    if selectors:
        prepare_symbols({"assetSnapshotDigest": digest, "symbols": selectors}, profile, inputs, assets)
    else:
        index = (inputs / "snapshot.json").read_bytes()
        snapshot = json.loads(index)
        body = {"schemaVersion": 1, "activePacks": snapshot["activePacks"]}
        require(snapshot["assetSnapshotDigest"] == digest
                and encode(snapshot) == index and hashlib.sha256(encode(body)).hexdigest() == digest,
                "ASSET_SNAPSHOT_DRIFT", "The frozen asset manifest differs from the pinned snapshot.")

    embedded, links = {}, {}
    for i, selector in enumerate(selectors):
        filename = f"symbol-{i}.svg"
        data = (assets / filename).read_bytes()
        parse_xml(data, "svg")
        (output / filename).write_bytes(data)
        embedded[selector] = "base64:" + base64.b64encode(data).decode("ascii")
        links[selector] = filename
    by_id = {row["id"]: row for row in rows}
    for row in rows:
        if "styleAlias" in row:
            source = read_xml(inputs / row["styleAlias"], "qml")
            path = scratch / row["styleAlias"]
            path.write_bytes(portable_qml(source))
            row["styleAlias"] = path
    for style in request["styles"]:
        filename = style["id"] + ".qml"
        data = qml(style, embedded, request["qgisVersion"], digest)
        xml = parse_xml(data, "qml")
        inspect_style(xml, "qml")
        (output / filename).write_bytes(portable_qml(xml))
        if style["kind"] != "graduated":
            by_id[style["id"]]["styleAlias"] = output / filename
    if request["styles"]:
        data = sld(request["styles"], links, digest)
        inspect_style(parse_xml(data, "sld"), "sld")
        (output / "style.sld").write_bytes(data)


def apply_graduated_styles(styles, layers, output):
    """Read back generated literal rules, including the NULL tests used in graduated styles."""
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import QgsFeatureRenderer, QgsReadWriteContext, QgsVectorLayer

    families = {"point": "Point", "line": "LineString", "polygon": "Polygon"}
    for style in styles:
        if style["kind"] != "graduated":
            continue
        layer = layers[style["id"]]
        require(isinstance(layer, QgsVectorLayer), "INVALID_STYLE", "Graduated styles require a vector layer.")
        geometry = int(layer.geometryType())
        expected = families[style["geometry"]]
        actual = tuple(families.values())[geometry] if 0 <= geometry < len(families) else "Unknown"
        if actual != expected:
            raise DiagnosticRefusal(dict(code="INVALID_STYLE", phase="input", reason="TYPE_MISMATCH",
                                         fieldRole="geometry", expected=expected, actual=actual))
        document = QDomDocument()
        data = (output / (style["id"] + ".qml")).read_bytes()
        require(document.setContent(data)[0], "OUTPUT_QC_FAILED", "Qt could not read the generated graduated QML.")
        renderer = QgsFeatureRenderer.load(document.documentElement().firstChildElement("renderer-v2"), QgsReadWriteContext())
        require(renderer is not None and renderer.type() == "RuleRenderer",
                "OUTPUT_QC_FAILED", "QGIS could not recover the generated graduated renderer.")
        layer.setRenderer(renderer)


def checked_template(project, inputs, name):
    from asset_bindings import template_layout

    try:
        path = inputs / name
        read_xml(path, "qpt")
        return template_layout(project, path.read_bytes())
    except ValueError as error:
        raise Refusal("INVALID_QPT", "Use a static QGIS print template with supported items.") from error


def native_frames(layout):
    from qgis.core import QgsLayoutItemMap

    return [item for item in layout.items() if isinstance(item, QgsLayoutItemMap)]


def qa_round_limit(request):
    options = request.get("visualQa", {})
    require(isinstance(options, dict) and options.keys() <= {"maxRounds"},
            "INVALID_VISUAL_QA", "Only maxRounds may be requested. Other adjustments require human approval.")
    rounds = options.get("maxRounds", MAX_QA_ROUNDS)
    require(type(rounds) is int and 1 <= rounds <= MAX_QA_ROUNDS,
            "INVALID_VISUAL_QA", "Set maxRounds to an integer from 1 to 3.")
    return rounds


def png_metrics(image, background):
    """Measure all pixels, compositing transparent pixels over the layout page color."""
    import numpy as np
    from qgis.PyQt.QtGui import QImage

    rgba = image.convertToFormat(QImage.Format.Format_RGBA8888)
    if rgba.isNull():
        raise DiagnosticRefusal(dict(code="RESOURCE_LIMIT", phase="export", reason="LIMIT_EXCEEDED"))
    width, height = rgba.width(), rgba.height()
    bits = rgba.constBits()
    bits.setsize(height * rgba.bytesPerLine())
    pixels = np.frombuffer(bits, dtype=np.uint8).reshape(height, width, 4)
    srgb = np.arange(256) / 255
    linear = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    channels = linear * np.array([[0.2126], [0.7152], [0.0722]])
    background_luminance = sum(channels[i, channel] for i, channel in enumerate(background))
    foreground, luminance = 0, 0.0
    edge = 0
    top = right = bottom = left = False
    for start in range(0, height, 128):
        chunk = pixels[start:start + 128]
        alpha = chunk[:, :, 3]
        mask = (alpha != 0) & np.any(chunk[:, :, :3] != background, axis=2)
        foreground += np.count_nonzero(mask)
        colors = chunk[mask]
        light = channels[0, colors[:, 0]] + channels[1, colors[:, 1]] + channels[2, colors[:, 2]]
        luminance += float(np.sum(background_luminance + (light - background_luminance) * (colors[:, 3] / 255)))
        left = left or bool(mask[:, 0].any())
        right = right or bool(mask[:, -1].any())
        start_row, end_row = 0, len(mask)
        if start == 0:
            top = bool(mask[0].any())
            edge += np.count_nonzero(mask[0])
            start_row += 1
        if start + len(chunk) == height:
            bottom = bool(mask[-1].any())
            if height > 1:
                edge += np.count_nonzero(mask[-1])
                end_row -= 1
        edge += np.count_nonzero(mask[start_row:end_row, ::max(1, width - 1)])
    perimeter = width * min(2, height) + max(0, height - 2) * min(2, width)
    clipped_edges = [side for side, hit in zip(("top", "right", "bottom", "left"), (top, right, bottom, left)) if hit]
    mean = luminance / foreground if foreground else background_luminance
    return {"blankRatio": 1 - foreground / (width * height),
            "edgeClipRatio": edge / perimeter, "clippedEdges": clipped_edges,
            "contrastRatio": min(21.0, (max(mean, background_luminance) + 0.05) /
                                 (min(mean, background_luminance) + 0.05))}


def label_metrics(results):
    """Count logical labels, including candidates rejected by PAL."""
    placed = unplaced = overlapping = 0
    for result in results.values():
        positions = result.allLabels()
        count, collisions = measure_positions([pos for pos in positions if not pos.isUnplaced])
        dropped = [pos for pos in positions if pos.isUnplaced]
        unplaced += len({pos.groupedLabelId for pos in dropped if pos.groupedLabelId})
        unplaced += sum(not pos.groupedLabelId for pos in dropped)
        placed += count
        overlapping += collisions
    return {"placedLabelCount": placed, "unplacedLabelCount": unplaced,
            "labelRetentionRatio": placed / (placed + unplaced) if placed + unplaced else 1.0,
            "labelOverlapRate": overlapping / placed if placed else 0.0}


def extent_bounds(frame):
    extent = frame.extent()
    bounds = [extent.xMinimum(), extent.yMinimum(), extent.xMaximum(), extent.yMaximum()]
    return bounds if extent.isFinite() and not extent.isEmpty() else []


def observe_fields(request, inputs, output):
    """Read one numeric attribute per frozen layer without loading feature geometry."""
    from qgis.core import QgsFeatureRequest, QgsProject, QgsVariantUtils, QgsVectorLayer

    project = QgsProject()
    layers = {}
    remaining = request["maxObservations"]
    result = []
    try:
        layers = load_layers(request["fields"], inputs, project)
        for row in request["fields"]:
            layer = layers[row["id"]]
            index = layer.fields().indexFromName(row["field"]) if isinstance(layer, QgsVectorLayer) else -1
            if index < 0 or not layer.fields()[index].isNumeric():
                raise DiagnosticRefusal(dict(code="INVALID_STYLE", phase="input", reason="TYPE_MISMATCH",
                                             fieldRole="attribute"))
            query = QgsFeatureRequest().setFlags(QgsFeatureRequest.NoGeometry).setSubsetOfAttributes([index])
            values, null_count = [], 0
            for feature in layer.getFeatures(query):
                if remaining == 0:
                    raise DiagnosticRefusal(dict(code="RESOURCE_LIMIT", phase="input", reason="LIMIT_EXCEEDED",
                                                 fieldRole="attribute"))
                remaining -= 1
                value = feature.attribute(index)
                if QgsVariantUtils.isNull(value):
                    null_count += 1
                elif type(value) in (int, float) and math.isfinite(value) and (type(value) is float or float(value) == value):
                    values.append(value)
                else:
                    raise DiagnosticRefusal(dict(code="INVALID_STYLE", phase="input", reason="INVALID",
                                                 fieldRole="attribute"))
            result.append({"id": row["id"], "values": values, "nullCount": null_count})
        (output / "observations.json").write_bytes(json.dumps(result, separators=(",", ":"), allow_nan=False).encode())
        return {}
    finally:
        layers.clear()
        project.clear()


def positive_size(*values):
    return all(math.isfinite(value) and value > 0 for value in values)


def layout_integrity(layout, fitted=(), spec=None):
    """Measure visible items and their content bounds after native PNG export."""
    from qgis.core import (Qgis, QgsLayoutItemLegend, QgsLayoutItemScaleBar, QgsLayoutUtils, QgsLegendRenderer)

    page = layout.pageCollection().page(0)
    page_rect = page.mapRectToScene(page.rect()).adjusted(-1e-6, -1e-6, 1e-6, 1e-6)
    boxes = {item.id(): box for item, box in fitted}

    def visible(item):
        return item.isVisible() and not item.excludeFromExports() and item.effectiveOpacity() > 0

    def clipped(item):
        return not page_rect.contains(item.mapRectToScene(item.rect()))

    def legend(item):
        model = item.model()
        nonempty = any(node.layer() and model.layerLegendNodes(node) for node in model.rootGroup().findLayers())
        if item.resizeToContents():
            return nonempty, None
        context = QgsLayoutUtils.createRenderContextForLayout(layout, None)
        return nonempty, QgsLegendRenderer(model, item.legendSettings()).minimumSize(context)

    def scale_bar(item):
        linked = item.linkedMap()
        valid = (linked is not None and visible(linked) and bool(extent_bounds(linked))
                 and positive_size(linked.scale(), item.mapUnitsPerScaleBarUnit())
                 and item.numberOfSegments() + item.numberOfSegmentsLeft() > 0)
        if item.segmentSizeMode() == Qgis.ScaleBarSegmentSizeMode.FitWidth:
            valid = (valid and positive_size(item.minimumBarWidth(), item.maximumBarWidth())
                     and item.maximumBarWidth() >= item.minimumBarWidth())
        else:
            valid = valid and positive_size(item.unitsPerSegment())
        return valid, layout.convertToLayoutUnits(item.minimumSize())

    def component(key, item_type, inspect):
        items = [item for item in layout.items() if isinstance(item, item_type)]
        drawn = [item for item in items if visible(item)]
        valid, cut = bool(drawn) and len(drawn) == len(items), False
        for item in drawn:
            content_valid, minimum = inspect(item)
            size = item.rect()
            valid = valid and content_valid and positive_size(size.width(), size.height())
            box = boxes.get(item.id())
            if minimum is not None:
                valid = valid and positive_size(minimum.width(), minimum.height())
                cut = cut or minimum.width() > size.width() + 1e-6 or minimum.height() > size.height() + 1e-6
            cut = (cut or clipped(item)
                   or (box is not None and (size.width() > box["width"] or size.height() > box["height"])))
        return {"required": bool(items) or (spec is not None and key in spec),
                "present": bool(drawn), "valid": valid, "clipped": cut}

    frames = native_frames(layout)
    return {"legend": component("legend", QgsLayoutItemLegend, legend),
            "scaleBar": component("scaleBar", QgsLayoutItemScaleBar, scale_bar),
            "mapExtents": [extent_bounds(frame) if visible(frame) and not frame.rect().isEmpty() else []
                           for frame in frames],
            "mapExtentClipped": any(visible(frame) and clipped(frame) for frame in frames)}


def layout_png(layout, page, path, fitted=(), spec=None):
    from qgis.PyQt.QtGui import QImageReader
    from qgis.core import QgsLayoutExporter

    settings = QgsLayoutExporter.ImageExportSettings()
    settings.dpi = page["dpi"]
    settings.exportMetadata = False
    settings.generateWorldFile = False
    exporter = QgsLayoutExporter(layout)
    try:
        result = exporter.exportToImage(str(path), settings)
    except RuntimeError as error:
        raise DiagnosticRefusal(dict(code="RENDER_FAILED", phase="export", reason="FAILED", fieldRole="output")) from error
    require_export_success(result)
    image = QImageReader(str(path), b"png").read()
    require(not image.isNull() and abs(image.width() - page["width"] * page["dpi"] / 25.4) <= 1
            and abs(image.height() - page["height"] * page["dpi"] / 25.4) <= 1,
            "OUTPUT_QC_FAILED", "PNG readback dimensions differ from the print layout.")
    background = layout.pageCollection().page(0).pageStyleSymbol().color().getRgb()[:3]
    metrics = {**png_metrics(image, background), **label_metrics(exporter.labelingResults()),
               **layout_integrity(layout, fitted, spec)}
    return metrics["placedLabelCount"], metrics


def revision_items(layout):
    from qgis.core import QgsLayoutItem, QgsLayoutItemGroup, QgsLayoutItemPage

    return (item for item in layout.items() if isinstance(item, QgsLayoutItem)
            and not isinstance(item, (QgsLayoutItemGroup, QgsLayoutItemPage)))


def export_baseline(layout, spec):
    """QGIS assigns fresh UUIDs on template load. Replace any inherited binding before saving."""
    for item in revision_items(layout):
        item.setCustomProperty(BASELINE_UUID, item.uuid().strip("{}").lower())
    return export_qpt(layout, spec)


def revision_item_ids(path):
    """Advertise UUIDs from the selected QPT, in the order recorded in the document."""
    from qgis.core import QgsLayoutItemRegistry

    types = QgsLayoutItemRegistry.ItemType
    items = read_xml(path, "qpt").findall("LayoutItem")
    ids = [item.get("uuid", "").strip("{}").lower() for item in items
           if item.get("type") not in (str(int(types.LayoutPage)), str(int(types.LayoutGroup)))]
    return [item_id for item_id in ids if re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", item_id)][:128]


def revise_layout(layout, inputs, revision):
    """Bind the candidate delta to the independently staged QPT identity and item map."""
    from layout_revision import LayoutRevisionError, apply_layout_revision

    baseline = revision["baseline"]
    path = inputs / BASELINE_LAYOUT_NAME
    base_digest = sha(path)
    ids = revision_item_ids(path)
    require(base_digest == baseline["baseDigest"] and ids == baseline["itemIds"],
            "LAYOUT_REVISION_BINDING_MISMATCH", "The candidate layout differs from the frozen baseline.")
    items_by_id = {}
    for item in revision_items(layout):
        key = item.customProperty(BASELINE_UUID)
        if key in ids:
            require(key not in items_by_id, "LAYOUT_REVISION_BINDING_MISMATCH", "Duplicate baseline item binding.")
            items_by_id[key] = item
    require(len(items_by_id) == len(ids), "LAYOUT_REVISION_BINDING_MISMATCH", "Missing baseline item binding.")
    try:
        apply_layout_revision(layout, revision["delta"], base_digest=base_digest,
                              revision=baseline["revision"], layout_id="layout", items_by_id=items_by_id)
    except LayoutRevisionError as error:
        raise Refusal(error.code, str(error)) from error


def compact_thematic_legend(layout):
    """Separate the legend headings from the swatches without increasing each row's height."""
    from qgis.PyQt.QtGui import QFont
    from qgis.core import Qgis, QgsLegendStyle

    item = layout.itemById(ITEM_PREFIX + "legend")
    component, side = Qgis.LegendComponent, QgsLegendStyle.Side
    for role, size in ((component.Title, 14), (component.Subgroup, 11), (component.SymbolLabel, 9)):
        style = item.rstyle(role)
        format_ = style.textFormat()
        format_.setFont(QFont("DejaVu Sans", size))
        format_.setSize(size)
        style.setTextFormat(format_)
    item.setStyleMargin(component.Title, side.Bottom, 2.5)
    item.setStyleMargin(component.Subgroup, side.Top, 2)
    # Fallback glyphs can extend below the height QGIS reserves for the subgroup.
    item.setStyleMargin(component.Subgroup, side.Bottom, 3)
    item.setStyleMargin(component.Symbol, side.Top, 1)
    item.setStyleMargin(component.SymbolLabel, side.Top, 1)
    item.setSymbolHeight(3)
    item.adjustBoxSize()


def print_layout(project, layers, spec, output, inputs=None, template=None, revision=None, bind_items=False,
                 thematic_layers=()):
    equal_earth = spec and spec["frames"] and spec["frames"][0]["crs"] == "EPSG:8857"
    if equal_earth:
        from qgis.core import QgsCoordinateReferenceSystem

        project.setCrs(QgsCoordinateReferenceSystem("EPSG:8857"))
    if template or revision:
        layout = checked_template(project, inputs, BASELINE_LAYOUT_NAME if revision else template)
        frames = native_frames(layout)
        require(layout.pageCollection().pageCount() == 1 and 1 <= len(frames) <= 32,
                "INVALID_QPT", "Use a single page and 1 to 32 template map frames.")
        frame_layers = {ITEM_PREFIX + "map-" + row["id"]: [layers[key] for key in row["layers"]]
                        for row in spec["frames"]} if spec else {}
        if spec:
            require(set(frame_layers) == {frame.id() for frame in frames} and len(frames) == len(frame_layers),
                    "OUTPUT_QC_FAILED", "The frozen layout map frames differ from the selected composition.")
        for frame in frames:
            frame.setFollowVisibilityPreset(False)
            frame.setLayers(frame_layers[frame.id()] if spec else list(layers.values()))
            frame.setKeepLayerSet(True)
            require(frame.extent().isFinite() and not frame.extent().isEmpty(),
                    "INVALID_QPT", "Set a valid extent for each QPT map frame.")
        dimensions = layout.pageCollection().page(0).sizeWithUnits()
        page = {"width": dimensions.width(), "height": dimensions.height(), "dpi": layout.renderContext().dpi()}
        if spec:
            require(all(math.isclose(value, spec["page"][key], rel_tol=0, abs_tol=1e-6) for key, value in page.items()),
                    "OUTPUT_QC_FAILED", "The frozen layout page differs from the selected composition.")
        else:
            require(1 <= page["width"] <= 1000 and 1 <= page["height"] <= 1000 and 1 <= page["dpi"] <= 600
                    and page["width"] * page["height"] * (page["dpi"] / 25.4)**2 <= 16_000_000,
                    "INVALID_QPT", "Use a bounded template page size and resolution.")
        fitted = [(item, spec[key]) for key in ("legend", "scaleBar")
                  if spec and key in spec and (item := layout.itemById(ITEM_PREFIX + key)) is not None]
        frame_count = len(frames)
    else:
        validate_spec(spec, set(layers))
        require(all("[%" not in spec[key]["text"] for key in ("title", "metadata") if key in spec),
                "INVALID_LAYOUT", "Use literal layout titles and metadata.")
        # The portable QPT reader rejects URI schemes even in literal text.
        if any(URI.search(re.sub(r"\s+", "", spec[key]["text"])) for key in ("title", "metadata") if key in spec):
            raise DiagnosticRefusal(dict(code="INVALID_LAYOUT", phase="layout", reason="RULE_VIOLATION"))
        layout, fitted = compose(project, spec, layers)
        if "legend" in spec and any(key in thematic_layers for key in spec["frames"][0]["layers"]):
            compact_thematic_legend(layout)
        if equal_earth and "scaleBar" in spec:
            from qgis.core import Qgis

            scale_bar = layout.itemById(ITEM_PREFIX + "scaleBar")
            scale_bar.applyDefaultSize(Qgis.DistanceUnit.Kilometers)
            scale_bar.setUnits(Qgis.DistanceUnit.Kilometers)
            scale_bar.setUnitLabel("km")
            scale_bar.setHeight(2)
            scale_bar.refresh()
        page = spec["page"]
        frame_count = len(spec["frames"])
    if revision:
        revise_layout(layout, inputs, revision)
    placed, metrics = layout_png(layout, page, output / "layout.png", fitted, spec)
    for item, box in fitted:
        require_fitted_size(item, box)
    qpt = output / LAYOUT_NAME
    data = export_baseline(layout, spec) if bind_items else export_qpt(layout, spec)
    if template or revision:
        root = parse_xml(data, "qpt")
        root.remove(root.find(SPEC_TAG))
        qpt.write_bytes(ET.tostring(root, encoding="utf-8"))
        actual = checked_template(project, output, qpt.name)
        require(actual.pageCollection().pageCount() == 1 and len(native_frames(actual)) == frame_count,
                "OUTPUT_QC_FAILED", "QPT readback differs from the rendered template.")
    else:
        qpt.write_bytes(data)
        require(parse_qpt(qpt, set(layers)) == spec, "OUTPUT_QC_FAILED", "QPT readback differs from the print layout.")
    return placed, frame_count, metrics


def bind_atlas_template(template, configured, primary, index, title, spec):
    from qgis.core import QgsLayoutItemLabel, QgsLayoutSize

    frames = native_frames(template)
    named = {item.id(): item for item in frames}
    require(template.pageCollection().pageCount() == 1 and len(frames) == 2 and set(named) == {"main", "index"},
            "INVALID_QPT", "Use a single page with map frames named main and index.")
    page = spec["page"]
    template.pageCollection().page(0).setPageSize(QgsLayoutSize(page["width"], page["height"]))
    template.renderContext().setDpi(page["dpi"])
    for item, source in ((named["main"], primary), (named["index"], index)):
        item.attemptMove(source.positionWithUnits())
        item.attemptResize(source.sizeWithUnits())
        item.setCrs(source.crs())
        item.setFollowVisibilityPreset(False)
        item.setLayers(source.layers())
        item.setKeepLayerSet(True)
        item.zoomToExtent(source.extent())
        item.setAtlasDriven(source.atlasDriven())
        if source.atlasDriven():
            item.setAtlasScalingMode(source.atlasScalingMode())
            item.setAtlasMargin(source.atlasMargin())
            item.setScale(source.scale())
    template.setReferenceMap(named["main"])
    source_atlas = configured.atlas()
    atlas = template.atlas()
    atlas.setCoverageLayer(source_atlas.coverageLayer())
    atlas.setEnabled(True)
    if source_atlas.filterFeatures():
        require(atlas.setFilterExpression(source_atlas.filterExpression())[0],
                "INVALID_ATLAS", "QGIS refused the coverage filter.")
        atlas.setFilterFeatures(True)
    atlas.setPageNameExpression(source_atlas.pageNameExpression())
    atlas.setSortExpression(source_atlas.sortExpression())
    atlas.setSortAscending(source_atlas.sortAscending())
    atlas.setSortFeatures(source_atlas.sortFeatures())
    label = None
    if title is not None:
        labels = [item for item in template.items() if isinstance(item, QgsLayoutItemLabel) and item.id() == "nameFrame"]
        require(len(labels) == 1, "INVALID_QPT", "Add a label named nameFrame to the atlas template.")
        label = labels[0]
        label.attemptMove(title.positionWithUnits())
        label.attemptResize(title.sizeWithUnits())
    return template, named["main"], named["index"], label


def atlas_layout(project, rows, layers, spec, inputs, template):
    atlas_worker.validate(spec, rows)
    layout, primary, index, title = atlas_worker.create_layout(project, layers, spec)
    if template:
        return bind_atlas_template(
            checked_template(project, inputs, template), layout, primary, index, title, spec)
    return layout, primary, index, title


def export_atlas(project, rows, layers, spec, output, scratch, budget, inputs=None, template=None):
    from osgeo import gdal

    if "geopdf" in spec["formats"]:
        driver = gdal.GetDriverByName("PDF")
        require(driver and driver.GetMetadataItem("DCAP_CREATE") == "YES" and driver.GetMetadataItem("DMD_OPENOPTIONLIST"),
                "GEOPDF_UNAVAILABLE", "The GDAL runtime needs GeoPDF creation and readback support.")
    layout, primary, index, title = atlas_layout(project, rows, layers, spec, inputs, template)
    pages, _ = atlas_worker.page_manifest(layout, primary, index, title, spec, output, scratch, budget)
    return pages


def atlas_qa_policy(request):
    policy = request.get("atlasQaPolicy", {})
    require(isinstance(policy, dict) and policy.keys() <= {"mode", "maxPages"},
            "INVALID_ATLAS_QA_POLICY", "Use only mode and maxPages for Atlas QA.")
    mode, cap = policy.get("mode", "smart"), policy.get("maxPages", 3)
    require(mode in ("smart", "even", "all") and type(cap) is int and 1 <= cap <= atlas_worker.MAX_PAGES,
            "INVALID_ATLAS_QA_POLICY", "Choose smart, even or all and an integer maxPages from 1 to 24.")
    return {"mode": mode, "maxPages": cap}


def atlas_qa_indices(total, policy):
    mode, cap = policy["mode"], policy["maxPages"]
    if mode == "all":
        require(total <= atlas_worker.MAX_PAGES, "ATLAS_QA_PAGE_LIMIT", "All-page Atlas QA supports at most 24 pages.")
        return list(range(total))
    count = min(total, cap)
    if count <= 1:
        return list(range(count))
    if mode == "smart":
        return [0, total - 1] if count == 2 else [0, (total - 1) // 2, total - 1]
    return [i * (total - 1) // (count - 1) for i in range(count)]


def atlas_qa_budget(policy, size):
    require(policy["mode"] != "all" or size <= MAX_ATLAS_QA_BYTES,
            "ATLAS_QA_BUDGET_EXCEEDED", "All-page Atlas QA previews and summary must fit in 128 KiB.")


def atlas_qa_filename(page_index):
    return ATLAS_QA_PNG if page_index == 0 else f"atlas-qa-{page_index + 1:03}.png"


def plan_all_atlas_pages(request, inputs, policy):
    from qgis.core import QgsProject

    spec, rows = request["spec"], request["layers"]
    atlas_worker.validate(spec, rows)
    project = QgsProject()
    layout = None
    try:
        layers = load_layers(rows, inputs, project)
        atlas_worker.apply_labels(rows, layers, inputs)
        layout, primary, index, title = atlas_worker.create_layout(project, layers, spec)
        atlas = layout.atlas()
        require(atlas.beginRender(), "EMPTY_ATLAS", "The atlas filter selected no usable pages.")
        try:
            # Check the all-page cap before the shared manifest reader applies its general export limit.
            atlas_qa_indices(atlas.count(), policy)
        finally:
            atlas.endRender()
        pages, _ = atlas_worker.page_manifest(layout, primary, index, title, spec, None, None, 0)
        return {"pages": pages}
    finally:
        del layout
        project.clear()


def atlas_preview(project, rows, layers, spec, output, inputs, template, policy):
    layout, primary, index, title = atlas_layout(project, rows, layers, spec, inputs, template)
    atlas = layout.atlas()
    require(atlas.beginRender(), "EMPTY_ATLAS", "The atlas filter selected no usable pages.")
    try:
        total = atlas.count()
        selected = set(atlas_qa_indices(total, policy))
        require(1 <= total <= atlas_worker.MAX_PAGES, "INVALID_ATLAS", "Select 1 to 24 atlas pages per export.")
        observations, previews, preview_bytes = [], [], 0
        for page_index in range(total):
            require(atlas.seekTo(page_index), "ATLAS_FAILED", f"Unable to render Atlas QA page {page_index + 1}.")
            feature = atlas.createExpressionContext().feature()
            require(feature.isValid(), "INVALID_ATLAS", "Atlas QA requires a valid coverage feature on each page.")
            feature_id = str(feature.id())
            if title is not None:
                name = atlas.nameForPage(page_index) if "pageName" in spec else feature_id
                require("[%" not in name, "INVALID_ATLAS", "Use page names without template expressions.")
                title.setText(name)
            keep = page_index in selected
            path = output / (atlas_qa_filename(page_index) if keep else ".atlas-qa-unretained.png")
            _, metrics = layout_png(layout, spec["page"], path)
            if not index.extent().contains(primary.extent()):
                metrics["mapExtentClipped"] = True
            observation = {"pageIndex": page_index, "featureId": feature_id, "metrics": metrics}
            observations.append(observation)
            if keep:
                size = path.stat().st_size
                preview_bytes += size
                previews.append({**observation, "pageNumber": page_index + 1,
                                 "artifact": {"file": path.name, "sha256": sha(path), "bytes": size}})
                atlas_qa_budget(policy, preview_bytes)
            else:
                path.unlink()
        count = len(previews)
        evidence = {**policy, "totalPageCount": total, "pages": previews, "observations": observations,
                    "coverage": {"inspectedPageCount": count, "ratio": count / total, "complete": count == total},
                    "passed": all(qa_penalty(page["metrics"]) == 0 for page in observations)}
        atlas_qa_budget(policy, preview_bytes + len(encode(evidence)))
        return evidence
    finally:
        atlas.endRender()


def padded_spec(spec, padding):
    """Expand a declarative page without changing the scale, size or extent of its items."""
    require(type(padding) is int and padding in QA_PADDING_MM,
            "INVALID_VISUAL_QA", "Only 1 or 2 mm of canvas padding is pre-approved.")
    page = spec["page"]
    width, height, dpi = page["width"] + 2 * padding, page["height"] + 2 * padding, page["dpi"]
    if max(width, height) > 600 or math.ceil(width * dpi / 25.4) * math.ceil(height * dpi / 25.4) > 25_000_000:
        return None

    def shift(item):
        return {**item, "x": item["x"] + padding, "y": item["y"] + padding}

    result = {**spec, "page": {**page, "width": width, "height": height}}
    if "frames" in spec:
        result["frames"] = [shift(frame) for frame in spec["frames"]]
    for key in COMPONENTS | {"main", "index", "nameFrame"}:
        if key in spec:
            result[key] = shift(spec[key])
    return result


def integrity_failures(metrics):
    legend, scale = metrics["legend"], metrics["scaleBar"]
    return (legend["required"] and not legend["present"], legend["present"] and not legend["valid"], legend["clipped"],
            scale["required"] and not scale["present"], scale["present"] and not scale["valid"], scale["clipped"],
            not metrics["mapExtents"] or not all(metrics["mapExtents"]), metrics["mapExtentClipped"])


def pixel_label_deficits(metrics):
    return (max(0, metrics["blankRatio"] - 0.995), metrics["edgeClipRatio"],
            max(0, 1.5 - metrics["contrastRatio"]) / 1.5, metrics["labelOverlapRate"])


def qa_penalty(metrics):
    """Zero means all pixel, label and layout integrity checks passed."""
    blank, edge, contrast, overlap = pixel_label_deficits(metrics)
    return blank + edge + contrast + overlap + (1 - metrics["labelRetentionRatio"]) + sum(integrity_failures(metrics))


def qa_preserves(current, previous):
    """Reject lost labels, changed valid extents, and newly broken layout checks."""
    return (current["placedLabelCount"] >= previous["placedLabelCount"]
            and current["unplacedLabelCount"] <= previous["unplacedLabelCount"]
            and current["labelRetentionRatio"] >= previous["labelRetentionRatio"]
            and all(not old["required"] or new["required"] for new, old in
                    ((current[key], previous[key]) for key in ("legend", "scaleBar")))
            and len(current["mapExtents"]) == len(previous["mapExtents"])
            and all(not old or new == old for new, old in zip(current["mapExtents"], previous["mapExtents"], strict=True))
            and all(not new or old for new, old in zip(integrity_failures(current), integrity_failures(previous), strict=True)))


def qa_improves(current, previous, atlas):
    """Accept a lower page penalty only if every aligned page is preserved."""
    if len(current) != len(previous):
        return False
    improved = False
    for new, old in zip(current, previous, strict=True):
        penalty, last = qa_penalty(new), qa_penalty(old)
        if penalty > last or not qa_preserves(new, old):
            return False
        if atlas and any(a > b for a, b in zip(pixel_label_deficits(new), pixel_label_deficits(old), strict=True)):
            return False
        improved = improved or penalty < last
    return improved


def visual_qa(draw, spec, allow_padding, limit, scratch, output, png_name, atlas=False):
    """Stage improvements without accepting a regression on any inspected Atlas page."""
    candidate = scratch / f"visual-qa-{png_name}"
    candidate.mkdir()
    rounds, best_metrics, best_identity = [], None, None
    current, adjustments = spec, {}
    for number in range(1, limit + 1):
        placed, frames, readback = draw(current, candidate)
        if atlas:
            pages = readback["observations"]
            metrics = [page["metrics"] for page in pages]
            identity = (readback["totalPageCount"], [(page["pageIndex"], page["featureId"]) for page in pages])
        else:
            metrics, identity = [readback], None
        png = candidate / png_name
        digest = sha(png)
        rounds.append({"round": number, "pngSha256": digest, "metrics": metrics[0], "adjustments": adjustments})
        if best_metrics is not None and (identity != best_identity or not qa_improves(metrics, best_metrics, atlas)):
            reason = "no_improvement"
            break
        best_metrics, best_identity = metrics, identity
        for path in candidate.iterdir():
            copyfile(path, output / path.name)
        best = (number, {"file": png_name, "sha256": digest, "bytes": png.stat().st_size}, current, placed, frames)
        if all(qa_penalty(page) == 0 for page in metrics):
            reason = "passed"
            break
        if number == limit:
            reason = "max_rounds_reached"
            break
        padding = QA_PADDING_MM[number - 1]
        current = padded_spec(spec, padding) if allow_padding and any(page["edgeClipRatio"] > 0 for page in metrics) else None
        if current is None:
            reason = "no_whitelisted_adjustment"
            break
        adjustments = {"canvasPaddingMm": padding}

    selected, artifact, selected_spec, placed, frames = best
    return {"maxRounds": limit, "rounds": rounds, "selectedRound": selected,
            "selectedArtifact": artifact, "stopReason": reason}, selected_spec, placed, frames


def atlas_visual_qa(project, rows, layers, spec, inputs, template, policy, limit, scratch, output):
    evidence = []

    def draw(current, candidate):
        round_evidence = atlas_preview(project, rows, layers, current, candidate, inputs, template, policy)
        evidence.append(round_evidence)
        return 0, 0, round_evidence

    preview, selected_spec, _, _ = visual_qa(draw, spec, not template, limit, scratch, output, ATLAS_QA_PNG, atlas=True)
    selected = {key: value for key, value in evidence[preview["selectedRound"] - 1].items() if key != "observations"}
    selected.update(maxRounds=limit, selectedRound=preview["selectedRound"], stopReason=preview["stopReason"],
                    rounds=[{"totalPageCount": attempt["totalPageCount"], "pngSha256": entry["pngSha256"],
                             "pages": attempt["observations"]}
                            for entry, attempt in zip(preview["rounds"], evidence, strict=True)])
    return preview, selected, selected_spec


def render(request, inputs, output, scratch):
    from qgis.core import Qgis, QgsLabelingEngineSettings, QgsProject

    rounds = qa_round_limit(request)
    policy = atlas_qa_policy(request)
    selection_limit = selection_feature_limit(request)
    revision_path = inputs / LAYOUT_REVISION_NAME
    revision = json.loads(revision_path.read_bytes()) if revision_path.is_file() else None
    if revision is not None:
        require(not request.get("atlas") and not request.get("atlasTemplate")
                and (request.get("layout") or request.get("layoutTemplate")),
                "INVALID_LAYOUT_REVISION", "Layout revisions require a single-page job without Atlas.")
    rows = [dict(row) for row in request["layers"]]
    project = QgsProject()
    project.setEllipsoid("NONE")
    engine = QgsLabelingEngineSettings()
    engine.setFlag(Qgis.LabelingFlag.UseAllLabels, False)
    engine.setFlag(Qgis.LabelingFlag.UsePartialCandidates, False)
    engine.setFlag(Qgis.LabelingFlag.CollectUnplacedLabels, True)
    project.setLabelingEngineSettings(engine)
    layers = {}
    try:
        for entry in request.get("assetFiles", []):
            require(sha(inputs / entry["name"]) == entry["sha256"], "ASSET_SNAPSHOT_DRIFT",
                    "The staged QGIS asset differs from its approved bytes.")
        export_styles(request, rows, inputs, output, scratch)
        layers = load_layers(rows, inputs, project)
        apply_graduated_styles(request["styles"], layers, output)
        tweaks = apply_tweaks(request["tweaks"], rows, layers, inputs, output, request["qgisVersion"],
                              request["assetSnapshotDigest"], selection_limit)
        labeled = [row for row in rows if row["labelRequested"]]
        export_labels(labeled, layers, inputs, output)
        layout = request.get("layout")
        template = request.get("layoutTemplate")
        atlas = request.get("atlas")
        atlas_template = request.get("atlasTemplate")
        if revision and layout:
            layout = parse_qpt(inputs / BASELINE_LAYOUT_NAME, set(layers))
        if layout or template:
            thematic_layers = {row["layerId"] for row in request.get("classifications", [])
                               if len(row["classCounts"]) >= 5}
            visual, _, placed, frame_count = visual_qa(
                lambda spec, folder: print_layout(project, layers, spec, folder, inputs, template, revision,
                                                  bind_items=request.get("revisionBaseline") and not revision,
                                                  thematic_layers=thematic_layers),
                layout, not template and revision is None, rounds, scratch, output, "layout.png")
        else:
            placed, frame_count = 0, 0
        if atlas:
            preview, atlas_evidence, atlas = atlas_visual_qa(
                project, rows, layers, atlas, inputs, atlas_template, policy, rounds, scratch, output)
            if not (layout or template):
                visual = preview
            visual["atlas"] = atlas_evidence
        budget = request["outputBytes"] - sum(path.stat().st_size for path in output.iterdir())
        require(budget > 0, "BUDGET_EXCEEDED", "The styles and layout exceed the configured export limit.")
        pages = export_atlas(project, rows, layers, atlas, output, scratch, budget,
                             inputs, atlas_template) if atlas else []
        if atlas:
            inspected = atlas_evidence["rounds"][atlas_evidence["selectedRound"] - 1]["pages"]
            require(len(pages) == len(inspected)
                    and all(actual["featureId"] == observed["featureId"] and actual["pageIndex"] == observed["pageIndex"] + 1
                            for actual, observed in zip(pages, inspected, strict=True)),
                    "OUTPUT_QC_FAILED", "Published Atlas pages differ from the inspected coverage features and order.")
        files = [{"file": path.name, "bytes": path.stat().st_size, "sha256": sha(path)}
                 for path in sorted(output.iterdir())]
        manifest = {"schemaVersion": 1, "assetSnapshotDigest": request["assetSnapshotDigest"], "layerCount": len(layers),
                    "selectedFeatureCount": sum(len(row["fids"]) for row in tweaks), "selections": tweaks,
                    "styledLayerCount": len(request["styles"]) + sum(
                        entry["format"] == "qml" for entry in request.get("boundAssets", [])),
                    "labeledLayerCount": len(labeled), "placedLabelCount": placed,
                    "frameCount": frame_count, "pages": pages, "files": files, "visualQa": visual}
        if request.get("boundAssets"):
            manifest["boundAssets"] = request["boundAssets"]
        if request.get("classifications"):
            manifest["classifications"] = request["classifications"]
        data = encode(manifest)
        if atlas:
            atlas_qa_budget(policy, len(data) + sum(page["artifact"]["bytes"] for page in atlas_evidence["pages"]))
        require(len(data) <= MAX_ATLAS_QA_BYTES and len(data) + sum(row["bytes"] for row in files) <= request["outputBytes"],
                "BUDGET_EXCEEDED", "The complete production bundle exceeds the configured limit.")
        (output / "production.json").write_bytes(data)
        result = {"manifestSha256": hashlib.sha256(data).hexdigest()}
        if request.get("revisionBaseline") and revision is None and not atlas and (layout or template):
            result["itemIds"] = revision_item_ids(output / LAYOUT_NAME)
        return result
    finally:
        layers.clear()
        project.clear()


def run(request, inputs, output):
    """Inspect frozen attributes, plan atlas pages or export with offscreen QGIS."""
    observing = request.get("operation") == "observe"
    planning = request.get("operation") == "plan"
    policy = atlas_qa_policy(request)
    if planning and policy["mode"] != "all":
        return atlas_worker.run({**request, "outputBytes": 0}, inputs, output)
    with TemporaryDirectory(prefix="gis-production-", dir="/tmp") as temp:
        scratch = Path(temp)
        app = configure_qgis(scratch, request["qgisPrefix"], request["qgisVersion"])
        failure = None
        try:
            if observing:
                result = observe_fields(request, inputs, output)
            elif planning:
                result = plan_all_atlas_pages(request, inputs, policy)
            else:
                result = render(request, inputs, output, scratch)
        except DiagnosticRefusal as error:
            failure = DiagnosticRefusal(error.diagnostic)
        except (Refusal, LayerRefusal) as error:
            failure = Refusal(error.code, str(error))
        except SymbolError as error:
            failure = DiagnosticRefusal(refusal_diagnostic(Refusal(str(error), ""), "CARTOGRAPHY_FAILED"))
        except WORKER_FAILURES as error:
            failure = DiagnosticRefusal(refusal_diagnostic(error, "CARTOGRAPHY_FAILED"))
        finally:
            app.exitQgis()
        if failure:
            raise failure
        return result


def main(inputs=Path("/input"), output=Path("/output")):
    try:
        value = run(json.loads((inputs / "request.json").read_bytes()), inputs, output)
    except WORKER_FAILURES as error:
        value = {"success": False, "error": refusal_diagnostic(error, "CARTOGRAPHY_FAILED")}
    print(json.dumps(value, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
