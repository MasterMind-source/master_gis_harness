"""Plan and export a data-driven, single-layout atlas with independent format readback."""

import hashlib
import json
import math
import re
import sys
from shutil import copyfile
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal as LayerRefusal
from labeling import apply_labels, label_fonts, literal_expression, real
from print_worker import DiagnosticRefusal, WORKER_FAILURES, load_layers, refusal_diagnostic, require_export_success
from safe_xml import Refusal, configure_qgis, require

FORMATS = {"png": "png", "tiff": "tif", "geotiff": "geo.tif", "pdf": "pdf", "svg": "svg", "geopdf": "geo.pdf"}
MAX_PAGES = 24
MANIFEST = "atlas.json"


def validate(spec, rows):
    pw, ph, dpi = (spec["page"][key] for key in ("width", "height", "dpi"))
    require(real(pw, 50, 600) and real(ph, 50, 600) and type(dpi) is int and 72 <= dpi <= 600
            and math.ceil(pw * dpi / 25.4) * math.ceil(ph * dpi / 25.4) <= 25_000_000,
            "INVALID_ATLAS", "Use a 50–600 mm page at 72–600 DPI with up to 25 million pixels.")
    require(re.fullmatch(r"EPSG:[1-9][0-9]{0,7}", spec["crs"]), "INVALID_ATLAS", "Use an EPSG atlas CRS.")
    ids = {row["id"] for row in rows}
    require(spec["coverageLayer"] in ids, "INVALID_ATLAS", "Bind the coverage layer to a local vector dataset.")
    for key in ("main", "index", "nameFrame"):
        if key == "nameFrame" and key not in spec:
            continue
        box = spec[key]
        x, y, width, height = (box[field] for field in ("x", "y", "width", "height"))
        require(real(x, 0, pw) and real(y, 0, ph) and real(width, 1, pw) and real(height, 1, ph)
                and x + width <= pw and y + height <= ph, "INVALID_ATLAS", "Each frame must fit on the page.")
        if key == "nameFrame":
            require(real(box["fontSize"], 5, 48), "INVALID_ATLAS", "Use 5–48 point page names.")
        else:
            layers = box["layers"]
            require(0 < len(layers) == len(set(layers)) and set(layers) <= ids, "INVALID_ATLAS",
                    "Each map needs distinct bound layer IDs.")
    ex = spec["index"]["extent"]
    require(len(ex) == 4 and all(real(v, -1e10, 1e10) for v in ex) and ex[0] < ex[2] and ex[1] < ex[3],
            "INVALID_ATLAS", "Use a finite ordered index map extent.")
    scale = spec["scale"]
    require((scale["mode"] == "margin" and real(scale["percent"], 0, 200))
            or (scale["mode"] == "fixed" and real(scale["denominator"], 1, 1e10)), "INVALID_ATLAS",
            "Use a margin percentage from 0 to 200 or a positive fixed scale denominator.")
    formats = spec["formats"]
    require(0 < len(formats) == len(set(formats)) and set(formats) <= FORMATS.keys(), "INVALID_ATLAS",
            "Select distinct atlas file formats.")


def create_layout(project, layers, spec):
    from qgis.core import (Qgis, QgsCoordinateReferenceSystem, QgsExpression, QgsFillSymbol, QgsLayoutItemLabel, QgsLayoutItemMap,
                           QgsLayoutItemMapOverview, QgsLayoutPoint, QgsLayoutSize, QgsPrintLayout, QgsRectangle,
                           QgsTextFormat, QgsVectorLayer)

    coverage = layers[spec["coverageLayer"]]
    require(isinstance(coverage, QgsVectorLayer) and coverage.isSpatial(), "INVALID_ATLAS",
            "Atlas coverage must be a spatial vector layer.")
    crs = QgsCoordinateReferenceSystem(spec["crs"])
    require(crs.isValid(), "INVALID_ATLAS", "Use an EPSG CRS known to QGIS.")
    project.setCrs(crs)
    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    layout.setName("Map atlas")
    page = spec["page"]
    layout.pageCollection().pages()[0].setPageSize(QgsLayoutSize(page["width"], page["height"]))
    layout.renderContext().setDpi(page["dpi"])

    def place(item, key):
        frame = spec[key]
        layout.addLayoutItem(item)
        item.setId(key)
        item.attemptMove(QgsLayoutPoint(frame["x"], frame["y"]))
        item.attemptResize(QgsLayoutSize(frame["width"], frame["height"]))

    def map_item(key):
        item = QgsLayoutItemMap(layout)
        place(item, key)
        item.setCrs(crs)
        item.setLayers([layers[layer_id] for layer_id in spec[key]["layers"]])
        item.setKeepLayerSet(True)
        item.setFrameEnabled(True)
        item.zoomToExtent(QgsRectangle(*spec["index"]["extent"]))
        return item

    primary = map_item("main")
    index = map_item("index")
    index.setZValue(primary.zValue() + 1)
    layout.setReferenceMap(primary)

    overview = QgsLayoutItemMapOverview("Atlas page extent", index)
    overview.setFrameSymbol(QgsFillSymbol.createSimple({"style": "no", "outline_color": "#c72528", "outline_width": "0.6"}))
    overview.setLinkedMap(primary)
    index.overviews().addOverview(overview)

    title = None
    if "nameFrame" in spec:
        title = QgsLayoutItemLabel(layout)
        style = QgsTextFormat()
        style.setFont(label_fonts([]))
        style.setSize(spec["nameFrame"]["fontSize"])
        style.setSizeUnit(Qgis.RenderUnit.Points)
        title.setTextFormat(style)
        place(title, "nameFrame")
        title.setZValue(index.zValue() + 1)

    atlas = layout.atlas()
    atlas.setCoverageLayer(coverage)
    atlas.setEnabled(True)
    names = coverage.fields().names()
    if "filter" in spec:
        condition = literal_expression(spec["filter"], names)
        require(atlas.setFilterExpression(condition.expression())[0], "INVALID_EXPRESSION", "QGIS refused the coverage filter.")
        atlas.setFilterFeatures(True)
    if "pageName" in spec:
        literal_expression(spec["pageName"], names, concatenate=True)
        atlas.setPageNameExpression(spec["pageName"])
    sort = spec.get("sortField")
    require(sort is None or sort in names, "INVALID_ATLAS", "The atlas sort field must exist on the coverage layer.")
    atlas.setSortExpression(QgsExpression.quotedColumnRef(sort) if sort is not None else "$id")
    atlas.setSortFeatures(True)
    atlas.setSortAscending(not spec.get("descending", False))
    primary.setAtlasDriven(True)
    scale = spec["scale"]
    if scale["mode"] == "fixed":
        primary.setScale(scale["denominator"])
        primary.setAtlasScalingMode(QgsLayoutItemMap.Fixed)
    else:
        require(coverage.geometryType() != Qgis.GeometryType.Point, "INVALID_ATLAS", "Point coverage requires fixed scale.")
        primary.setAtlasScalingMode(QgsLayoutItemMap.Auto)
        primary.setAtlasMargin(scale["percent"] / 100)
    return layout, primary, index, title


def geospatial(dataset, crs):
    from osgeo import osr

    observed = dataset.GetSpatialRef()
    expected = osr.SpatialReference()
    expected.ImportFromWkt(crs.toWkt())
    if observed:
        observed.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    transform = dataset.GetGeoTransform(can_return_null=True)
    require(observed and expected.IsSame(observed) and transform and all(math.isfinite(value) for value in transform)
            and transform[1] * transform[5] != transform[2] * transform[4],
            "OUTPUT_QC_FAILED", "The exported atlas page has no usable georeferencing in the requested CRS.")
    return transform


def verify_file(path, fmt, layout, primary, page):
    from osgeo import gdal

    with path.open("rb") as stream:
        magic = stream.read(8)
    if fmt in {"png", "tiff", "geotiff"}:
        driver = "PNG" if fmt == "png" else "GTiff"
        require(magic == b"\x89PNG\r\n\x1a\n" if fmt == "png" else magic[:4] in {b"II*\x00", b"MM\x00*"},
                "OUTPUT_QC_FAILED", "Unexpected raster file signature.")
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER, allowed_drivers=[driver], sibling_files=[])
        require(dataset is not None and dataset.GetFileList() == [str(path)] and dataset.RasterCount >= 3
                and abs(dataset.RasterXSize - page["width"] * page["dpi"] / 25.4) <= 1
                and abs(dataset.RasterYSize - page["height"] * page["dpi"] / 25.4) <= 1
                and dataset.GetRasterBand(1).ReadRaster(0, 0, 1, 1),
                "OUTPUT_QC_FAILED", "The raster could not be decoded at the requested dimensions.")
        if fmt != "png":
            require(float(dataset.GetMetadataItem("TIFFTAG_XRESOLUTION") or 0) == page["dpi"]
                    and float(dataset.GetMetadataItem("TIFFTAG_YRESOLUTION") or 0) == page["dpi"],
                    "OUTPUT_QC_FAILED", "TIFF resolution tags differ from the requested DPI.")
        if fmt == "geotiff":
            transform = geospatial(dataset, primary.crs())
            # The full page is georeferenced from the primary map, including its page offset.
            coordinates = primary.scenePos()
            dpi = layout.renderContext().dpi()
            origin = gdal.ApplyGeoTransform(transform, coordinates.x() * dpi / 25.4, coordinates.y() * dpi / 25.4)
            extent = primary.extent()
            require(abs(origin[0] - extent.xMinimum()) <= abs(transform[1]) * 2
                    and abs(origin[1] - extent.yMaximum()) <= abs(transform[5]) * 2,
                    "OUTPUT_QC_FAILED", "The GeoTIFF transform differs from the primary frame.")
    elif fmt == "svg":
        root = ET.parse(path).getroot()
        namespace = "{http://www.w3.org/2000/svg}"
        require(root.tag == namespace + "svg" and next(root.iter(namespace + "path"), None) is not None,
                "OUTPUT_QC_FAILED", "Expected an SVG document with vector geometry.")
    else:
        with path.open("rb") as stream:
            stream.seek(-min(1024, path.stat().st_size), 2)
            tail = stream.read()
        require(magic.startswith(b"%PDF-") and tail.rstrip().endswith(b"%%EOF"),
                "OUTPUT_QC_FAILED", "Expected a complete PDF document.")
        if fmt == "geopdf":
            try:
                dataset = gdal.OpenEx(str(path), gdal.OF_RASTER, allowed_drivers=["PDF"], sibling_files=[])
            except RuntimeError as error:
                raise Refusal("GEOPDF_UNAVAILABLE", "The GDAL PDF driver cannot read the exported GeoPDF.") from error
            require(dataset is not None, "GEOPDF_UNAVAILABLE", "The GDAL PDF driver cannot read the exported GeoPDF.")
            geospatial(dataset, primary.crs())


def export_page(layout, primary, spec, index, output, scratch, remaining):
    from osgeo import gdal
    from qgis.core import Qgis, QgsLayoutExporter

    exporter = QgsLayoutExporter(layout)
    dpi = spec["page"]["dpi"]
    produced = []
    raster = None
    for fmt in spec["formats"]:
        path = output / f"page-{index:03d}.{FORMATS[fmt]}"
        if fmt in {"png", "tiff", "geotiff"}:
            if raster is None:
                raster = scratch / "page.png"
                settings = QgsLayoutExporter.ImageExportSettings()
                settings.dpi = dpi
                settings.exportMetadata = False
                settings.generateWorldFile = False
                require_export_success(exporter.exportToImage(str(raster), settings))
            if fmt == "png":
                copyfile(raster, path)
            else:
                image = gdal.Open(str(raster))
                require(image is not None, "EXPORT_FAILED", "GDAL could not open the rendered page image.")
                tiff = gdal.GetDriverByName("GTiff").CreateCopy(str(path), image, options=["COMPRESS=DEFLATE"])
                require(tiff is not None, "EXPORT_FAILED", "GDAL could not encode the atlas TIFF.")
                require(tiff.SetMetadataItem("TIFFTAG_XRESOLUTION", str(dpi)) == 0
                        and tiff.SetMetadataItem("TIFFTAG_YRESOLUTION", str(dpi)) == 0
                        and tiff.SetMetadataItem("TIFFTAG_RESOLUTIONUNIT", "2") == 0,
                        "EXPORT_FAILED", "GDAL could not store atlas TIFF resolution metadata.")
                if fmt == "geotiff":
                    a, b, c, d, e, f = exporter.computeWorldFileParameters(dpi)
                    transform = (c - (a + b) / 2, a, b, f - (d + e) / 2, d, e)
                    require(tiff.SetGeoTransform(transform) == 0 and tiff.SetProjection(primary.crs().toWkt()) == 0,
                            "EXPORT_FAILED", "GDAL could not georeference the atlas TIFF.")
                tiff.Close()
                image.Close()
        else:
            settings = QgsLayoutExporter.SvgExportSettings() if fmt == "svg" else QgsLayoutExporter.PdfExportSettings()
            settings.dpi = dpi
            settings.exportMetadata = False
            settings.simplifyGeometries = False
            settings.forceVectorOutput = True
            settings.textRenderFormat = Qgis.TextRenderFormat.AlwaysText
            if fmt == "svg":
                status = exporter.exportToSvg(str(path), settings)
            else:
                settings.writeGeoPdf = fmt == "geopdf"
                settings.includeGeoPdfFeatures = False
                settings.appendGeoreference = settings.writeGeoPdf
                status = exporter.exportToPdf(str(path), settings)
            require_export_success(status)

        size = path.stat().st_size
        require(0 < size <= remaining, "BUDGET_EXCEEDED", "The atlas exceeds the configured export byte limit.")
        remaining -= size
        verify_file(path, fmt, layout, primary, spec["page"])
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        produced.append({"format": fmt, "file": path.name, "bytes": size, "sha256": digest})
    return produced, remaining


def page_manifest(layout, primary, index, title, spec, output, scratch, output_bytes):
    atlas = layout.atlas()
    require(atlas.beginRender(), "EMPTY_ATLAS", "The atlas filter selected no usable pages.")
    try:
        require(1 <= atlas.count() <= MAX_PAGES, "INVALID_ATLAS", f"Select 1 to {MAX_PAGES} atlas pages per export.")
        pages = []
        for i in range(atlas.count()):
            require(atlas.seekTo(i), "ATLAS_FAILED", "Unable to advance the QGIS atlas.")
            feature = atlas.createExpressionContext().feature()
            require(feature.isValid() and feature.hasGeometry() and not feature.geometry().isEmpty(),
                    "INVALID_ATLAS", "Each selected coverage feature must have a geometry.")
            extent = primary.extent()
            require(extent.isFinite() and not extent.isEmpty() and index.extent().contains(extent),
                    "INVALID_ATLAS", "The index extent must contain every active atlas map extent.")
            scale = spec["scale"]
            if scale["mode"] == "fixed":
                require(math.isclose(primary.scale(), scale["denominator"], rel_tol=0.01),
                        "OUTPUT_QC_FAILED", "The primary map differs from the requested fixed scale.")
            name = atlas.nameForPage(i) if "pageName" in spec else str(feature.id())
            require(0 < len(name) <= 120 and name.isprintable(), "INVALID_ATLAS",
                    "Page names must be printable and at most 120 characters.")
            if title is not None:
                # QgsLayoutItemLabel evaluates embedded expressions in its text.
                require("[%" not in name, "INVALID_ATLAS", "Use page names without template expressions.")
                title.setText(name)
                size = title.sizeForText()
                require(size.width() <= spec["nameFrame"]["width"] and size.height() <= spec["nameFrame"]["height"],
                        "INVALID_ATLAS", "Reserve more room for the page name.")
            row = {"pageIndex": i + 1, "featureId": str(feature.id()), "pageName": name}
            if output is not None:
                row["files"], output_bytes = export_page(layout, primary, spec, i + 1, output, scratch, output_bytes)
            pages.append(row)
        return pages, output_bytes
    finally:
        atlas.endRender()


def run(request, inputs, output):
    """Plan pages without writing files, or export a complete manifest and atlas directory."""
    rows, spec = request["layers"], request["spec"]
    validate(spec, rows)
    with TemporaryDirectory(prefix="gis-atlas-", dir="/tmp") as temp:
        scratch = Path(temp)
        app = configure_qgis(scratch, request["qgisPrefix"], request["qgisVersion"])
        failure = None
        try:
            return run_with_qgis(request, inputs, output, scratch)
        except DiagnosticRefusal as error:
            failure = DiagnosticRefusal(error.diagnostic)
        except (Refusal, LayerRefusal) as error:
            failure = Refusal(error.code, str(error))
        except WORKER_FAILURES as error:
            failure = DiagnosticRefusal(refusal_diagnostic(error, "ATLAS_FAILED"))
        finally:
            app.exitQgis()
        raise failure


def run_with_qgis(request, inputs, output, scratch):
    from osgeo import gdal
    from qgis.core import QgsProject

    spec, rows = request["spec"], request["layers"]
    if "geopdf" in spec["formats"]:
        driver = gdal.GetDriverByName("PDF")
        require(driver is not None and driver.GetMetadataItem("DCAP_CREATE") == "YES"
                and driver.GetMetadataItem("DMD_OPENOPTIONLIST"), "GEOPDF_UNAVAILABLE",
                "This GDAL runtime does not support both GeoPDF creation and readback.")
    project = QgsProject()
    layout = None
    try:
        layers = load_layers(rows, inputs, project)
        apply_labels(rows, layers, inputs)
        layout, primary, index, title = create_layout(project, layers, spec)
        planning = request["operation"] == "plan"
        pages, remaining = page_manifest(layout, primary, index, title, spec,
                                         None if planning else output, scratch, request["outputBytes"])
        if planning:
            return {"pages": pages}
        manifest = {"schemaVersion": 1, "crs": spec["crs"], "dpi": spec["page"]["dpi"], "overview": True, "pages": pages}
        data = json.dumps(manifest, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"
        require(len(data.encode("utf-8")) <= remaining, "BUDGET_EXCEEDED", "The atlas manifest exceeds the export byte limit.")
        path = output / MANIFEST
        path.write_bytes(data.encode("utf-8"))
        return {"manifest": path.read_text(encoding="utf-8")}
    finally:
        del layout
        project.clear()


def main():
    try:
        inputs = Path("/input")
        result = run(json.loads((inputs / "request.json").read_bytes()), inputs, Path("/output"))
    except WORKER_FAILURES as error:
        result = {"success": False, "error": refusal_diagnostic(error, "ATLAS_FAILED")}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
