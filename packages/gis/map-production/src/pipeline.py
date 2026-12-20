"""Compose read-back styles, labeling and layouts from one frozen cartography job."""

import base64
import hashlib
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
import atlas_worker
from files import Refusal as LayerRefusal
from label_worker import export_labels, verify_positions
from print_worker import SPEC_TAG, compose, export_qpt, load_layers, parse_qpt, validate_spec
from safe_xml import Refusal, configure_qgis, parse_xml, read_xml, require
from style_worker import inspect_style, make_symbol, qml, sld
from symbol_worker import SymbolError, encode, prepare_symbols


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def studio_digest(path, layer):
    """Match Studio's dataset and provider descriptor for the opened layer."""
    from qgis.core import QgsVectorLayer

    descriptor = [sha(path), layer.providerType(), layer.source().partition("|")[2],
                  layer.subsetString() if isinstance(layer, QgsVectorLayer) else "", layer.crs().authid()]
    return hashlib.sha256(json.dumps(descriptor).encode()).hexdigest()


def selected_ids(binding, change, digest, exists):
    """Reject stale identity or FIDs before changing the renderer."""
    selection = change["selection"]
    snapshot = binding.get("snapshot")
    require(snapshot and snapshot == {key: selection[key] for key in ("revision", "layerId", "dataDigest")}
            and digest == snapshot["dataDigest"], "SELECTION_DRIFT", "The frozen target layer differs from the click-back selection.")
    fids = [str(value) for value in selection.get("fids", [selection["fid"]])]
    require(1 <= len(fids) <= 8 and len(set(fids)) == len(fids) and str(selection["fid"]) in fids
            and all(re.fullmatch(r"0|-?[1-9][0-9]{0,18}", fid) and -(2**63) <= int(fid) < 2**63 for fid in fids)
            and sorted(fids, key=int) == change["fids"] and all(exists(int(fid)) for fid in fids),
            "INVALID_SELECTION", "One or more selected FIDs are absent from the frozen vector layer.")
    return sorted(fids, key=int)


def apply_tweaks(changes, rows, layers, inputs, output, version, asset_digest):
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
                            lambda fid: layer.getFeature(fid).isValid())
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


def print_layout(project, layers, spec, output, inputs=None, template=None):
    from qgis.PyQt.QtGui import QImageReader
    from qgis.core import QgsLayoutExporter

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
    path = output / "layout.png"
    settings = QgsLayoutExporter.ImageExportSettings()
    settings.dpi = page["dpi"]
    settings.exportMetadata = False
    settings.generateWorldFile = False
    exporter = QgsLayoutExporter(layout)
    require(exporter.exportToImage(str(path), settings) == QgsLayoutExporter.Success,
            "EXPORT_FAILED", "PyQGIS could not export the layout image.")
    for item, box in fitted:
        size = item.sizeWithUnits()
        require(size.width() <= box["width"] and size.height() <= box["height"],
                "INVALID_LAYOUT", "Reserve more room for the legend or scale bar.")
    image = QImageReader(str(path), b"png").read()
    require(not image.isNull() and abs(image.width() - page["width"] * page["dpi"] / 25.4) <= 1
            and abs(image.height() - page["height"] * page["dpi"] / 25.4) <= 1,
            "OUTPUT_QC_FAILED", "PNG readback dimensions differ from the print layout.")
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
    placed = sum(verify_positions([pos for pos in result.allLabels() if not pos.isUnplaced])
                 for result in exporter.labelingResults().values())
    return placed, frame_count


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


def export_atlas(project, rows, layers, spec, output, scratch, budget, inputs=None, template=None):
    from osgeo import gdal

    atlas_worker.validate(spec, rows)
    if "geopdf" in spec["formats"]:
        driver = gdal.GetDriverByName("PDF")
        require(driver and driver.GetMetadataItem("DCAP_CREATE") == "YES" and driver.GetMetadataItem("DMD_OPENOPTIONLIST"),
                "GEOPDF_UNAVAILABLE", "The GDAL runtime needs GeoPDF creation and readback support.")
    layout, primary, index, title = atlas_worker.create_layout(project, layers, spec)
    if template:
        layout, primary, index, title = bind_atlas_template(
            checked_template(project, inputs, template), layout, primary, index, title, spec)
    pages, _ = atlas_worker.page_manifest(layout, primary, index, title, spec, output, scratch, budget)
    return pages


def render(request, inputs, output, scratch):
    from qgis.core import Qgis, QgsLabelingEngineSettings, QgsProject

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
                             request["assetSnapshotDigest"])
        labeled = [row for row in rows if row["labelRequested"]]
        export_labels(labeled, layers, inputs, output)
        layout = request.get("layout")
        template = request.get("layoutTemplate")
        placed, frame_count = print_layout(project, layers, layout, output, inputs, template) if layout or template else (0, 0)
        budget = request["outputBytes"] - sum(path.stat().st_size for path in output.iterdir())
        require(budget > 0, "BUDGET_EXCEEDED", "The styles and layout exceed the configured export limit.")
        atlas = request.get("atlas")
        pages = export_atlas(project, rows, layers, atlas, output, scratch, budget,
                             inputs, request.get("atlasTemplate")) if atlas else []
        files = [{"file": path.name, "bytes": path.stat().st_size, "sha256": sha(path)}
                 for path in sorted(output.iterdir())]
        manifest = {"schemaVersion": 1, "assetSnapshotDigest": request["assetSnapshotDigest"], "layerCount": len(layers),
                    "selectedFeatureCount": sum(len(row["fids"]) for row in tweaks), "selections": tweaks,
                    "styledLayerCount": len(request["styles"]) + sum(
                        entry["format"] == "qml" for entry in request.get("boundAssets", [])),
                    "labeledLayerCount": len(labeled), "placedLabelCount": placed,
                    "frameCount": frame_count, "pages": pages, "files": files}
        if request.get("boundAssets"):
            manifest["boundAssets"] = request["boundAssets"]
        data = (json.dumps(manifest, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()
        require(len(data) <= 128 * 1024 and len(data) + sum(row["bytes"] for row in files) <= request["outputBytes"],
                "BUDGET_EXCEEDED", "The complete production bundle exceeds the configured limit.")
        (output / "production.json").write_bytes(data)
        return {"manifestSha256": hashlib.sha256(data).hexdigest()}
    finally:
        layers.clear()
        project.clear()


def run(request, inputs, output):
    """Plan atlas pages or export both compositions in one offscreen QGIS process."""
    if request.get("operation") == "plan":
        return atlas_worker.run({**request, "outputBytes": 0}, inputs, output)
    with TemporaryDirectory(prefix="gis-production-", dir="/tmp") as temp:
        scratch = Path(temp)
        app = configure_qgis(scratch, request["qgisPrefix"], request["qgisVersion"])
        failure = None
        try:
            result = render(request, inputs, output, scratch)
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
