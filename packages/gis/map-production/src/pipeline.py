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
from print_worker import COMPONENTS, SPEC_TAG, compose, export_qpt, load_layers, parse_qpt, validate_spec
from safe_xml import Refusal, configure_qgis, parse_xml, read_xml, require
from style_worker import inspect_style, make_symbol, qml, sld
from symbol_worker import SymbolError, encode, prepare_symbols

MAX_QA_ROUNDS = 3
QA_PADDING_MM = (1, 2)
ATLAS_QA_PNG = "atlas-preview.png"
MAX_ATLAS_QA_BYTES = 128 * 1024
MAX_SELECTION_DETAIL_FEATURES = 32
DEFAULT_SELECTION_DETAIL_FEATURES = 8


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
        by_id[style["id"]]["styleAlias"] = output / filename
    if request["styles"]:
        data = sld(request["styles"], links, digest)
        inspect_style(parse_xml(data, "sld"), "sld")
        (output / "style.sld").write_bytes(data)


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


def layout_png(layout, page, path):
    from qgis.PyQt.QtGui import QImageReader
    from qgis.core import QgsLayoutExporter

    settings = QgsLayoutExporter.ImageExportSettings()
    settings.dpi = page["dpi"]
    settings.exportMetadata = False
    settings.generateWorldFile = False
    exporter = QgsLayoutExporter(layout)
    require(exporter.exportToImage(str(path), settings) == QgsLayoutExporter.Success,
            "EXPORT_FAILED", "PyQGIS could not export the layout image.")
    image = QImageReader(str(path), b"png").read()
    require(not image.isNull() and abs(image.width() - page["width"] * page["dpi"] / 25.4) <= 1
            and abs(image.height() - page["height"] * page["dpi"] / 25.4) <= 1,
            "OUTPUT_QC_FAILED", "PNG readback dimensions differ from the print layout.")
    background = layout.pageCollection().page(0).pageStyleSymbol().color().getRgb()[:3]
    metrics = png_metrics(image, background)
    placed = overlapping = 0
    for result in exporter.labelingResults().values():
        count, collisions = measure_positions([pos for pos in result.allLabels() if not pos.isUnplaced])
        placed += count
        overlapping += collisions
    return placed, {**metrics, "labelOverlapRate": overlapping / placed if placed else 0.0}


def print_layout(project, layers, spec, output, inputs=None, template=None):
    if template:
        layout = checked_template(project, inputs, template)
        frames = native_frames(layout)
        require(layout.pageCollection().pageCount() == 1 and 1 <= len(frames) <= 32,
                "INVALID_QPT", "Use a single page and 1 to 32 template map frames.")
        for frame in frames:
            frame.setFollowVisibilityPreset(False)
            frame.setLayers(list(layers.values()))
            frame.setKeepLayerSet(True)
            require(frame.extent().isFinite() and not frame.extent().isEmpty(),
                    "INVALID_QPT", "Set a valid extent for each QPT map frame.")
        dimensions = layout.pageCollection().page(0).sizeWithUnits()
        page = {"width": dimensions.width(), "height": dimensions.height(), "dpi": layout.renderContext().dpi()}
        require(1 <= page["width"] <= 1000 and 1 <= page["height"] <= 1000 and 1 <= page["dpi"] <= 600
                and page["width"] * page["height"] * (page["dpi"] / 25.4)**2 <= 16_000_000,
                "INVALID_QPT", "Use a bounded template page size and resolution.")
        fitted = []
        frame_count = len(frames)
    else:
        validate_spec(spec, set(layers))
        require(all("[%" not in spec[key]["text"] for key in ("title", "metadata") if key in spec),
                "INVALID_LAYOUT", "Use literal layout titles and metadata.")
        layout, fitted = compose(project, spec, layers)
        page = spec["page"]
        frame_count = len(spec["frames"])
    placed, metrics = layout_png(layout, page, output / "layout.png")
    for item, box in fitted:
        size = item.sizeWithUnits()
        require(size.width() <= box["width"] and size.height() <= box["height"],
                "INVALID_LAYOUT", "Reserve more room for the legend or scale bar.")
    qpt = output / "layout.qpt"
    data = export_qpt(layout, spec)
    if template:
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
    layout, _, _, title = atlas_layout(project, rows, layers, spec, inputs, template)
    atlas = layout.atlas()
    require(atlas.beginRender(), "EMPTY_ATLAS", "The atlas filter selected no usable pages.")
    try:
        total = atlas.count()
        selected = atlas_qa_indices(total, policy)
        require(1 <= total <= atlas_worker.MAX_PAGES, "INVALID_ATLAS", "Select 1 to 24 atlas pages per export.")
        inspected, preview_bytes = [], 0
        for page_index in selected:
            require(atlas.seekTo(page_index), "ATLAS_FAILED", f"Unable to render Atlas QA page {page_index + 1}.")
            if title is not None:
                name = atlas.nameForPage(page_index) if "pageName" in spec else str(atlas.createExpressionContext().feature().id())
                require("[%" not in name, "INVALID_ATLAS", "Use page names without template expressions.")
                title.setText(name)
            path = output / atlas_qa_filename(page_index)
            _, metrics = layout_png(layout, spec["page"], path)
            size = path.stat().st_size
            preview_bytes += size
            inspected.append({"pageIndex": page_index, "pageNumber": page_index + 1, "metrics": metrics,
                              "artifact": {"file": path.name, "sha256": sha(path), "bytes": size}})
            atlas_qa_budget(policy, preview_bytes)
        count = len(inspected)
        evidence = {**policy, "totalPageCount": total, "pages": inspected,
                    "coverage": {"inspectedPageCount": count, "ratio": count / total, "complete": count == total},
                    "passed": all(qa_penalty(page["metrics"]) == 0 for page in inspected)}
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


def qa_penalty(metrics):
    """Sum threshold deficits. Zero means all four visual checks passed."""
    return (max(0, metrics["blankRatio"] - 0.995) + metrics["edgeClipRatio"]
            + max(0, 1.5 - metrics["contrastRatio"]) / 1.5 + metrics["labelOverlapRate"])


def visual_qa(draw, spec, allow_padding, limit, scratch, output, png_name):
    """Keep the lowest-penalty round in the atomic publication staging directory."""
    candidate = scratch / f"visual-qa-{png_name}"
    candidate.mkdir()
    rounds, best_penalty = [], math.inf
    current, adjustments = spec, {}
    for number in range(1, limit + 1):
        placed, frames, metrics = draw(current, candidate)
        png = candidate / png_name
        digest = sha(png)
        rounds.append({"round": number, "pngSha256": digest, "metrics": metrics, "adjustments": adjustments})
        penalty = qa_penalty(metrics)
        if penalty >= best_penalty:
            reason = "no_improvement"
            break
        best_penalty = penalty
        for path in candidate.iterdir():
            copyfile(path, output / path.name)
        best = (number, {"file": png_name, "sha256": digest, "bytes": png.stat().st_size}, current, placed, frames)
        if penalty == 0:
            reason = "passed"
            break
        if number == limit:
            reason = "max_rounds_reached"
            break
        padding = QA_PADDING_MM[number - 1]
        current = padded_spec(spec, padding) if allow_padding and metrics["edgeClipRatio"] > 0 else None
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
        # The legacy preview governs padding. Coverage passes only when every selected page passes.
        return 0, 0, round_evidence["pages"][0]["metrics"]

    preview, selected_spec, _, _ = visual_qa(draw, spec, not template, limit, scratch, output, ATLAS_QA_PNG)
    return preview, evidence[preview["selectedRound"] - 1], selected_spec


def render(request, inputs, output, scratch):
    from qgis.core import Qgis, QgsLabelingEngineSettings, QgsProject

    rounds = qa_round_limit(request)
    policy = atlas_qa_policy(request)
    selection_limit = selection_feature_limit(request)
    rows = [dict(row) for row in request["layers"]]
    project = QgsProject()
    project.setEllipsoid("NONE")
    engine = QgsLabelingEngineSettings()
    engine.setFlag(Qgis.LabelingFlag.UseAllLabels, False)
    engine.setFlag(Qgis.LabelingFlag.UsePartialCandidates, False)
    project.setLabelingEngineSettings(engine)
    layers = {}
    try:
        for entry in request.get("assetFiles", []):
            require(sha(inputs / entry["name"]) == entry["sha256"], "ASSET_SNAPSHOT_DRIFT",
                    "The staged QGIS asset differs from its approved bytes.")
        export_styles(request, rows, inputs, output, scratch)
        layers = load_layers(rows, inputs, project)
        tweaks = apply_tweaks(request["tweaks"], rows, layers, inputs, output, request["qgisVersion"],
                              request["assetSnapshotDigest"], selection_limit)
        labeled = [row for row in rows if row["labelRequested"]]
        export_labels(labeled, layers, inputs, output)
        layout = request.get("layout")
        template = request.get("layoutTemplate")
        atlas = request.get("atlas")
        atlas_template = request.get("atlasTemplate")
        if layout or template:
            visual, _, placed, frame_count = visual_qa(
                lambda spec, folder: print_layout(project, layers, spec, folder, inputs, template),
                layout, not template, rounds, scratch, output, "layout.png")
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
        data = encode(manifest)
        if atlas:
            atlas_qa_budget(policy, len(data) + sum(page["artifact"]["bytes"] for page in atlas_evidence["pages"]))
        require(len(data) <= MAX_ATLAS_QA_BYTES and len(data) + sum(row["bytes"] for row in files) <= request["outputBytes"],
                "BUDGET_EXCEEDED", "The complete production bundle exceeds the configured limit.")
        (output / "production.json").write_bytes(data)
        return {"manifestSha256": hashlib.sha256(data).hexdigest()}
    finally:
        layers.clear()
        project.clear()


def run(request, inputs, output):
    """Plan atlas pages or export both compositions in one offscreen QGIS process."""
    planning = request.get("operation") == "plan"
    policy = atlas_qa_policy(request)
    if planning and policy["mode"] != "all":
        return atlas_worker.run({**request, "outputBytes": 0}, inputs, output)
    with TemporaryDirectory(prefix="gis-production-", dir="/tmp") as temp:
        scratch = Path(temp)
        app = configure_qgis(scratch, request["qgisPrefix"], request["qgisVersion"])
        failure = None
        try:
            result = plan_all_atlas_pages(request, inputs, policy) if planning else render(request, inputs, output, scratch)
        except (Refusal, LayerRefusal) as error:
            failure = (error.code, str(error))
        finally:
            app.exitQgis()
        if failure:
            raise Refusal(*failure)
        return result


def main():
    try:
        inputs = Path("/input")
        value = run(json.loads((inputs / "request.json").read_bytes()), inputs, Path("/output"))
    except (Refusal, LayerRefusal) as error:
        value = {"error": error.code, "message": str(error)}
    except SymbolError as error:
        value = {"error": str(error), "message": "Verify the SVG selector and pinned asset snapshot."}
    except (ImportError, OSError, RuntimeError, ValueError, OverflowError, ET.ParseError):
        value = {"error": "CARTOGRAPHY_FAILED", "message": "Check the PyQGIS deployment and cartography inputs."}
    print(json.dumps(value, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
