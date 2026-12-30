"""Render and check a PAL preview after native labeling QML readback."""

import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal as LayerRefusal
from labeling import create_labeling, encode_profile, is_cjk, read_label_xml, read_profile, real
from print_worker import load_layers
from safe_xml import Refusal, configure_qgis, require


def check_preview(spec):
    require(re.fullmatch(r"EPSG:[1-9][0-9]{0,7}", spec["crs"]) is not None and len(spec["extent"]) == 4
            and all(real(value, -1e10, 1e10) for value in spec["extent"]),
            "INVALID_PREVIEW", "Use a finite extent in an EPSG CRS.")
    x0, y0, x1, y1 = spec["extent"]
    require(x0 < x1 and y0 < y1 and all(type(spec[key]) is int for key in ("width", "height", "dpi"))
            and 16 <= spec["width"] <= 10000 and 16 <= spec["height"] <= 10000
            and spec["width"] * spec["height"] <= 25_000_000 and 72 <= spec["dpi"] <= 600,
            "INVALID_PREVIEW", "Use an ordered extent and at most 25 million pixels at 72–600 DPI.")


def export_labels(rows, layers, inputs, output):
    from qgis.PyQt.QtXml import QDomDocument
    from qgis.core import QgsAbstractVectorLayerLabeling, QgsReadWriteContext

    for row in rows:
        layer = layers[row["id"]]
        bindings = set(row) & {"labels", "rules", "labelingAlias"}
        require(len(bindings) <= 1, "INVALID_LABELING", "Choose a field style, rules or reusable labeling QML.")
        if "labelingAlias" in bindings:
            spec, native = read_profile(inputs / row["labelingAlias"], layer)
            spec["obstacleWeight"] = row["obstacleWeight"]
            native = create_labeling(layer, spec)
        else:
            spec = {key: value for key, value in row.items() if key in {"labels", "rules", "obstacleWeight"}}
            native = create_labeling(layer, spec)
        qml = output / ("labels-" + row["id"] + ".qml")
        qml.write_bytes(encode_profile(layer, spec, native))
        observed, rebuilt = read_profile(qml, layer)
        require(observed == spec, "OUTPUT_QC_FAILED", "The portable labeling profile differs after readback.")

        document = QDomDocument()
        checked = read_label_xml(qml).find("labeling")
        require(document.setContent(ET.tostring(checked, encoding="utf-8"))[0],
                "OUTPUT_QC_FAILED", "Qt could not read the emitted labeling XML.")
        decoded = QgsAbstractVectorLayerLabeling.create(document.documentElement(), QgsReadWriteContext())
        require(decoded is not None and decoded.type() == rebuilt.type(), "OUTPUT_QC_FAILED",
                "QGIS did not recover the emitted labeling settings.")
        layer.setLabeling(decoded)
        layer.setLabelsEnabled(True)


def measure_positions(positions, *, reject_overlaps=False):
    """Count placed and overlapping labels using the rendered footprints of all PAL parts."""
    from qgis.PyQt.QtGui import QFontMetrics
    from qgis.core import QgsFeature, QgsSpatialIndex

    index = QgsSpatialIndex(QgsSpatialIndex.FlagStoreFeatureGeometries)
    labels = [("group", pos.groupedLabelId) if pos.groupedLabelId else ("position", i)
              for i, pos in enumerate(positions)]
    overlapping = set()
    for i, position in enumerate(positions):
        geometry = position.labelGeometry
        require(not geometry.isEmpty(), "OUTPUT_QC_FAILED", "A placed label has no footprint.")
        for other in index.intersects(geometry.boundingBox()):
            if labels[other] == labels[i]:
                continue
            previous = index.geometry(other)
            intersection = geometry.intersection(previous)
            require(not intersection.lastError(), "OUTPUT_QC_FAILED", "QGIS could not intersect placed label footprints.")
            if intersection.area() > min(geometry.area(), previous.area()) * 1e-7:
                require(not reject_overlaps, "LABEL_COLLISION",
                        "Placed label footprints overlap. Increase clearance or adjust the viewport.")
                overlapping.update((labels[i], labels[other]))
        feature = QgsFeature(i)
        feature.setGeometry(geometry)
        index.addFeature(feature)
        cjk = {char for char in position.labelText if is_cjk(char)}
        if cjk:
            metrics = QFontMetrics(position.labelFont)
            require(all(metrics.inFontUcs4(ord(char)) for char in cjk), "FONT_UNAVAILABLE",
                    "Install a CJK font that covers the placed label text.")
    return len(set(labels)), len(overlapping)


def verify_positions(positions):
    """Return the placed label count or refuse overlapping footprints and missing glyphs."""
    placed, _ = measure_positions(positions, reject_overlaps=True)
    return placed


def render_preview(project, layers, spec, output):
    from qgis.PyQt.QtCore import QSize
    from qgis.PyQt.QtGui import QColor, QImageReader
    from qgis.core import (Qgis, QgsCoordinateReferenceSystem, QgsLabelingEngineSettings, QgsMapRendererSequentialJob,
                           QgsMapSettings, QgsRectangle)

    settings = QgsMapSettings()
    settings.setLayers(list(layers.values()))
    crs = QgsCoordinateReferenceSystem(spec["crs"])
    require(crs.isValid(), "INVALID_PREVIEW", "Use an EPSG code known to QGIS.")
    settings.setDestinationCrs(crs)
    settings.setTransformContext(project.transformContext())
    settings.setExtent(QgsRectangle(*spec["extent"]))
    settings.setOutputSize(QSize(spec["width"], spec["height"]))
    settings.setOutputDpi(spec["dpi"])
    settings.setBackgroundColor(QColor("white"))
    engine = QgsLabelingEngineSettings()
    engine.setFlag(Qgis.LabelingFlag.UseAllLabels, False)
    engine.setFlag(Qgis.LabelingFlag.UsePartialCandidates, False)
    engine.setFlag(Qgis.LabelingFlag.CollectUnplacedLabels, True)
    settings.setLabelingEngineSettings(engine)
    job = QgsMapRendererSequentialJob(settings)
    job.start()
    job.waitForFinished()
    results = job.takeLabelingResults()
    require(not job.errors() and results is not None, "RENDER_FAILED", "QGIS failed to render the labeling preview.")
    positions = results.allLabels()
    unplaced = sum(position.isUnplaced for position in positions)
    placed = [position for position in positions if not position.isUnplaced]
    placed_count = verify_positions(placed)
    path = output / "labels.png"
    require(job.renderedImage().save(str(path), "PNG"), "EXPORT_FAILED", "QGIS could not save the PNG preview.")
    image = QImageReader(str(path), b"png").read()
    require(not image.isNull() and (image.width(), image.height()) == (spec["width"], spec["height"]),
            "OUTPUT_QC_FAILED", "The decoded PNG dimensions differ from the preview request.")
    return {"width": image.width(), "height": image.height(), "placedCount": placed_count,
            "unplacedCount": unplaced, "overlapCount": 0, "layerCount": len(layers)}


def render(request, inputs, output):
    """Apply labeling jointly across the layers and produce a verified preview and QML set."""
    check_preview(request["preview"])
    with TemporaryDirectory(prefix="gis-labeling-", dir="/tmp") as scratch:
        app = configure_qgis(Path(scratch), request["qgisPrefix"], request["qgisVersion"])
        try:
            from qgis.core import QgsProject

            project = QgsProject()
            try:
                layers = load_layers(request["layers"], inputs, project)
                export_labels(request["layers"], layers, inputs, output)
                return render_preview(project, layers, request["preview"], output)
            finally:
                project.clear()
        finally:
            app.exitQgis()


REFUSAL_DIAGNOSTICS = {
    "INVALID_PREVIEW": ("INVALID_INPUT", "input", "INVALID"),
    "INVALID_LABELING": ("INVALID_LABELING", "input", "INVALID"),
    "INVALID_EXPRESSION": ("INVALID_LABELING", "input", "INVALID"),
    "INVALID_LAYER": ("INVALID_LAYER", "input", "INVALID"),
    "DRIVER": ("INVALID_LAYER", "input", "INVALID"),
    "ZONE_LAYER": ("INVALID_LAYER", "input", "INVALID"),
    "INVALID_STYLE": ("INVALID_STYLE", "input", "INVALID"),
    "INVALID_XML": ("INVALID_INPUT", "input", "INVALID"),
    "UNSAFE_XML": ("INVALID_INPUT", "input", "INVALID"),
    "FONT_UNAVAILABLE": ("FONT_UNAVAILABLE", "layout", "UNAVAILABLE"),
    "LABEL_COLLISION": ("OUTPUT_QC_FAILED", "layout", "OVERLAP"),
    "RENDER_FAILED": ("RENDER_FAILED", "layout", "FAILED"),
    "EXPORT_FAILED": ("EXPORT_FAILED", "export", "WRITE_FAILED"),
    "OUTPUT_QC_FAILED": ("OUTPUT_QC_FAILED", "export", "FAILED"),
    "VERSION": ("BACKEND_UNAVAILABLE", "preflight", "UNAVAILABLE"),
}


def failure_diagnostic(error):
    """Map a worker exception to the Host's closed diagnostic fields."""
    fallback = ("LABELING_FAILED", "execute", "FAILED")
    if isinstance(error, (Refusal, LayerRefusal)):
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
        result = render(json.loads((inputs / "request.json").read_bytes()), inputs, Path("/output"))
        reply = json.dumps(result, ensure_ascii=True, allow_nan=False)
    except Exception as error:
        reply = json.dumps({"success": False, "error": failure_diagnostic(error)})
    print(reply)


if __name__ == "__main__":
    main()
