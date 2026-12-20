"""One synchronous request loop owns the Qt application, project, painter and feature iterators."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import threading
from xml.parsers import expat
import zipfile

from qgis.PyQt.QtCore import QBuffer, QIODevice, QSize, QThread
from qgis.PyQt.QtGui import QColor, QImage, QPainter
from qgis.PyQt.QtXml import QDomDocument
from qgis.core import (
    Qgis, QgsApplication, QgsFeatureRequest, QgsLayoutExporter, QgsLayoutItemMap,
    QgsMapRendererCustomPainterJob, QgsMapSettings, QgsPrintLayout, QgsProject,
    QgsReadWriteContext, QgsRectangle, QgsVectorLayer,
)


sys.path.insert(0, str(Path(__file__).resolve().parent))
from asset_bindings import apply_qml, template_layout
from layer_interaction import (
    Refused, bounds, closest_feature, features_with_fids, query_attributes, require,
    select_features, set_layer_filter, set_layer_style, wire_fid,
)
from layout_interaction import inspect_layout, update_layout_item


def stamp(path, root):
    info = path.lstat()
    require(path.is_relative_to(root) and path.resolve() == path and path.is_file()
            and info.st_nlink == 1, "DATA_CHANGED")
    if path.suffix.lower() == ".gpkg":
        require(not any(Path(str(path) + ext).exists() for ext in ("-wal", "-journal")), "DATA_CHANGED")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def validate_archive(path):
    """Accept QGIS's inert public DOCTYPE, never an internal subset or entity declaration."""
    def valid(condition):
        require(condition, "INVALID_PROJECT")

    def doctype(name, system, public, internal):
        valid(name == "qgis" and not internal and system == "SYSTEM"
              and public == "http://mrcc.com/qgis.dtd")

    depth = 0
    layers = False

    def start(name, attributes):
        nonlocal depth, layers
        if depth == 0:
            valid(name == "qgis" and re.match(r"^\d+\.\d+", attributes.get("version", "")))
        if depth == 1 and name == "projectlayers":
            layers = True
        depth += 1

    def end(_name):
        nonlocal depth
        depth -= 1

    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            valid(len(entries) == len(set(archive.namelist())))
            valid(sum(entry.file_size for entry in entries) <= 512 * 1024 * 1024)
            for entry in entries:
                name = entry.filename
                valid(name == entry.orig_filename and not name.startswith("/") and "\\" not in name
                      and ".." not in name.split("/") and not stat.S_ISLNK(entry.external_attr >> 16))
            projects = [entry for entry in entries if entry.filename.lower().endswith(".qgs")]
            valid(len(projects) == 1 and "/" not in projects[0].filename and archive.testzip() is None)
            parser = expat.ParserCreate()
            parser.StartDoctypeDeclHandler = doctype
            parser.EntityDeclHandler = lambda *_: valid(False)
            parser.ExternalEntityRefHandler = lambda *_: 0
            parser.StartElementHandler = start
            parser.EndElementHandler = end
            with archive.open(projects[0]) as stream:
                parser.ParseFile(stream)
            valid(layers)
    except Exception as error:
        raise Refused("INVALID_PROJECT") from error


def layout_id(layout):
    return "layout_" + hashlib.sha256(layout.name().encode()).hexdigest()


def frames(layout):
    return [item for item in layout.items() if isinstance(item, QgsLayoutItemMap)]


def frame_id(item):
    return item.id() or item.uuid().strip("{}")


def layout_info(layout):
    def dimensions(item):
        size = layout.renderContext().measurementConverter().convert(item.sizeWithUnits(), Qgis.LayoutUnit.Millimeters)
        return dict(widthMm=size.width(), heightMm=size.height())

    return dict(layoutId=layout_id(layout), name=layout.name(),
                pages=[dimensions(page) for page in layout.pageCollection().pages()],
                frames=[dict(frameId=frame_id(item), layerIds=[layer.id() for layer in item.layers()],
                             extent=bounds(item.extent()), crs=item.crs().authid(), **dimensions(item))
                        for item in frames(layout)])


class Studio:
    def __init__(self, root, relative, revision):
        self.root = Path(root)
        self.path = self.root / relative
        self.revision = revision
        self.seq = 0
        self.frame = None
        self.sources = {}
        self.digests = {}
        self.styles = {}
        self.templates = {}
        self.project = QgsProject.instance()
        self.project_stamp = stamp(self.path, self.root)
        with self.path.open("rb") as stream:
            self.sha = hashlib.file_digest(stream, "sha256").hexdigest()
        validate_archive(self.path)
        require(self.project.read(str(self.path), Qgis.ProjectReadFlag.ForceReadOnlyLayers),
                "PROJECT_FAILED")
        self.tree = self.project.layerTreeRoot()
        self.manager = self.project.layoutManager()
        for layer in self.project.mapLayers().values():
            require(layer.isValid() and layer.providerType() in ("ogr", "gdal"), "PROJECT_FAILED")
            source = Path(layer.source().split("|", 1)[0])
            self.sources[layer.id()] = (source, stamp(source, self.root))
        self.check_data()

    def check_data(self):
        require(stamp(self.path, self.root) == self.project_stamp, "DATA_CHANGED")
        for path, previous in self.sources.values():
            require(stamp(path, self.root) == previous, "DATA_CHANGED")

    def layer(self, layer_id):
        layer = self.project.mapLayer(layer_id)
        require(layer is not None)
        return layer

    def layout(self, identity):
        for layout in self.manager.printLayouts():
            if layout_id(layout) == identity:
                return layout
        raise Refused("INVALID_INPUT")

    def digest(self, layer):
        # Pin the complete dataset, including geometry and attributes, to the selected sublayer.
        if layer.id() not in self.digests:
            path, _ = self.sources[layer.id()]
            with path.open("rb") as stream:
                data = hashlib.file_digest(stream, "sha256")
            descriptor = [data.hexdigest(), layer.providerType(), layer.source().partition("|")[2],
                          layer.subsetString() if isinstance(layer, QgsVectorLayer) else "", layer.crs().authid()]
            self.digests[layer.id()] = hashlib.sha256(json.dumps(descriptor).encode()).hexdigest()
        return self.digests[layer.id()]

    def visible(self, layer):
        return self.tree.findLayer(layer.id()).isVisible()

    def inspect(self):
        return dict(project=dict(path=str(self.path.relative_to(self.root)), sha256=self.sha,
                                 revision=self.revision, title=self.project.title(),
                                 dirty=self.project.isDirty(), crs=self.project.crs().authid()),
                    layers=[dict(layerId=layer.id(), name=layer.name(), visible=self.visible(layer),
                                 kind="vector" if isinstance(layer, QgsVectorLayer) else "raster",
                                 dataDigest=self.digest(layer), crs=layer.crs().authid(),
                                 **({"style_asset": self.styles[layer.id()]} if layer.id() in self.styles else {}))
                            for layer in self.tree.layerOrder()],
                    layouts=[dict(layout_info(layout), **self.template_metadata(layout))
                             for layout in self.manager.printLayouts()])

    def template_metadata(self, layout):
        asset = self.templates.get(layout.name())
        return {"template_asset": asset} if asset else {}

    def render_layout(self, params):
        layout = self.layout(params["layoutId"])
        page = layout.pageCollection().page(0)
        size = page.sizeWithUnits()
        require(size.width() > 0 and size.height() > 0)
        ratio = 2048 / max(size.width(), size.height())
        image = QgsLayoutExporter(layout).renderPageToImage(
            0, QSize(max(1, round(size.width() * ratio)), max(1, round(size.height() * ratio))))
        require(not image.isNull())
        buffer = QBuffer()
        buffer.open(QIODevice.OpenModeFlag.WriteOnly)
        require(image.save(buffer, "PNG"))
        rendered_layers = {layer.id() for item in frames(layout) for layer in item.layersToRender()}
        styles = [self.styles[key] for key in sorted(self.styles.keys() & rendered_layers)]
        return dict(layoutId=layout_id(layout), width=image.width(), height=image.height(),
                    png=base64.b64encode(bytes(buffer.data())).decode("ascii"),
                    **self.template_metadata(layout), **({"style_assets": styles} if styles else {}))

    def render(self, params):
        settings = QgsMapSettings()
        settings.setDestinationCrs(self.project.crs())
        settings.setTransformContext(self.project.transformContext())
        settings.setLayers([layer for layer in self.tree.layerOrder() if self.visible(layer)])
        settings.setFlag(Qgis.MapSettingsFlag.DrawSelection, True)
        settings.setSelectionColor(QColor("#ffff00"))
        settings.setOutputSize(QSize(params["width"], params["height"]))
        settings.setExtent(QgsRectangle(*params["extent"]))
        require(settings.hasValidSettings())
        image = QImage(settings.outputSize(), QImage.Format_ARGB32_Premultiplied)
        image.fill(QColor("white"))
        painter = QPainter(image)
        job = QgsMapRendererCustomPainterJob(settings, painter)
        try:
            job.renderSynchronously()
            require(not job.errors())
        finally:
            painter.end()
        buffer = QBuffer()
        require(buffer.open(QIODevice.WriteOnly) and image.save(buffer, "PNG"))
        self.frame = self.seq, settings
        return dict(width=image.width(), height=image.height(), extent=bounds(settings.visibleExtent()),
                    png=base64.b64encode(buffer.data()).decode("ascii"))

    def pick(self, params):
        require(self.frame and self.frame[0] == params["frameSeq"], "STALE")
        settings = self.frame[1]
        x, y = params["x"], params["y"]
        require(0 <= x < settings.outputSize().width() and 0 <= y < settings.outputSize().height())
        point = settings.mapToPixel().toMapCoordinates(x, y)
        radius = settings.mapUnitsPerPixel() * 4
        box = QgsRectangle(point.x() - radius, point.y() - radius, point.x() + radius, point.y() + radius)
        for layer in settings.layers():
            if not isinstance(layer, QgsVectorLayer) or params.get("layerId", layer.id()) != layer.id():
                continue
            if not layer.isInScaleRange(settings.scale()):
                continue
            request = QgsFeatureRequest().setDestinationCrs(self.project.crs(), self.project.transformContext())
            request.setFilterRect(box).setNoAttributes()
            fid = closest_feature(layer, request, point, radius)
            if fid is not None:
                return dict(revision=self.revision, layerId=layer.id(), dataDigest=self.digest(layer),
                            fid=wire_fid(fid))
        return None

    def verify(self, params):
        require(params["revision"] == self.revision, "STALE")
        layer = self.layer(params["layerId"])
        require(isinstance(layer, QgsVectorLayer) and self.visible(layer)
                and params["dataDigest"] == self.digest(layer))
        fids = set(map(int, [params["fid"], *params.get("fids", [])]))
        require(features_with_fids(layer, fids) == fids)
        return dict(path=str(self.path.relative_to(self.root)), sha256=self.sha)

    def export(self, params):
        fmt = params["format"]
        path = Path("export." + fmt)
        path.unlink(missing_ok=True)
        if fmt == "qpt":
            ok = self.layout(params["layoutId"]).saveAsTemplate(str(path.absolute()), QgsReadWriteContext())
        else:
            layer = self.layer(params["layerId"])
            save = layer.saveNamedStyle if fmt == "qml" else layer.saveSldStyle
            _, ok = save(str(path.absolute()))
        require(ok and path.stat().st_size <= 1048576)
        return dict(format=fmt, document=path.read_text(encoding="utf-8"))

    def sync(self, params):
        action = params["action"]
        if action == "visibility":
            self.tree.findLayer(self.layer(params["layerId"]).id()).setItemVisibilityChecked(params["visible"])
        elif action == "order":
            require(set(params["layerIds"]) == set(self.sources))
            self.tree.setCustomLayerOrder([self.layer(key) for key in params["layerIds"]])
            self.tree.setHasCustomLayerOrder(True)
        elif action == "frame":
            layout = self.layout(params["layoutId"])
            matches = [item for item in frames(layout) if frame_id(item) == params["frameId"]]
            require(len(matches) == 1)
            item = matches[0]
            layers = [self.layer(key) for key in params["layerIds"]]
            item.setFollowVisibilityPreset(False)
            item.setLayers(layers)
            item.setKeepLayerSet(True)
            item.setExtent(QgsRectangle(*params["extent"]))
        else:
            fmt, xml = params["asset"]["format"], params["asset"]["document"]
            require(not re.search(r"<!ENTITY|\bSYSTEM\s+['\"]", xml, re.I))
            metadata = params.get("metadata")
            if action == "template":
                name = params["name"]
                old = self.manager.layoutByName(name)
                require(fmt == "qpt" and (old is None or params.get("replace") is True))
                if metadata:
                    try:
                        layout = template_layout(self.project, xml)
                        for item in frames(layout):
                            if item.keepLayerSet() and not item.layers():
                                item.setLayers([layer for layer in self.tree.layerOrder() if self.visible(layer)])
                    except ValueError as error:
                        raise Refused("INVALID_INPUT") from error
                else:
                    doc = QDomDocument()
                    require(doc.setContent(xml)[0])
                    layout = QgsPrintLayout(self.project)
                    _, ok = layout.loadFromTemplate(doc, QgsReadWriteContext())
                    require(ok)
                name_for_insert = self.manager.generateUniqueTitle() if old is not None else name
                layout.setName(name_for_insert)
                require(self.manager.addLayout(layout))
                if old is not None:
                    if not self.manager.removeLayout(old):
                        require(self.manager.removeLayout(layout), "SYNC_FAILED")
                        raise Refused("INVALID_INPUT")
                    layout.setName(name)
                if metadata:
                    self.templates[name] = metadata
                else:
                    self.templates.pop(name, None)
            elif action == "style":
                require(fmt in ("qml", "sld"))
                layer = self.layer(params["layerId"])
                path = Path("style." + fmt)
                path.write_text(xml, encoding="utf-8")
                if metadata:
                    require(fmt == "qml")
                    try:
                        apply_qml(layer, path)
                    except ValueError as error:
                        raise Refused("SYNC_FAILED") from error
                    self.styles[layer.id()] = metadata
                else:
                    load = layer.loadNamedStyle if fmt == "qml" else layer.loadSldStyle
                    _, ok = load(str(path.absolute()))
                    require(ok, "SYNC_FAILED")
                    self.styles.pop(layer.id(), None)
                self.digests.pop(layer.id(), None)
            else:
                raise Refused("INVALID_INPUT")
        self.project.setDirty(True)
        self.frame = None
        self.revision += 1
        return self.inspect()

    def interact(self, params):
        action = params["action"]
        if action in ("inspect_layout", "update_layout_item"):
            layout = self.layout(params["layoutId"])
            result = inspect_layout(layout) if action == "inspect_layout" else update_layout_item(layout, params)
            identity = {"layoutId": params["layoutId"]}
        else:
            layer = self.layer(params["layerId"])
            require(action == "set_layer_style" or isinstance(layer, QgsVectorLayer))
            if action == "set_layer_style":
                result = set_layer_style(layer, params)
            elif action == "set_layer_filter":
                result = set_layer_filter(layer, params, self.project)
                self.digests.pop(layer.id(), None)
            elif action == "query_attributes":
                result = query_attributes(layer, params)
            elif action == "select_features":
                result = select_features(layer, params, self.project)
            else:
                raise Refused("INVALID_INPUT")
            identity = {"layerId": params["layerId"]}
        if action in ("set_layer_style", "set_layer_filter", "update_layout_item", "select_features"):
            if action != "select_features":
                self.project.setDirty(True)
            self.frame = None
            self.revision += 1
        return dict(action=action, **identity, **result)

    def dispatch(self, request):
        require(threading.current_thread() is threading.main_thread()
                and QThread.currentThread() == self.project.thread(), "PROJECT_FAILED")
        require(request["projectRevision"] == self.revision and request["requestSeq"] > self.seq, "STALE")
        self.seq = request["requestSeq"]
        self.check_data()
        method = request["method"]
        if method == "inspect":
            result = self.inspect()
        else:
            operation = {"render": self.render, "pick": self.pick, "verify": self.verify,
                         "export": self.export, "sync": self.sync, "renderLayout": self.render_layout,
                         "interact": self.interact}[method]
            result = operation(request["params"])
        self.check_data()
        return result


def main():
    os.umask(0o077)
    app = QgsApplication([], False, os.environ["QGIS_CUSTOM_CONFIG_PATH"])
    app.setMaxThreads(1)
    app.initQgis()
    studio = None
    try:
        for line in sys.stdin:
            request = json.loads(line)
            response = dict(projectRevision=request["projectRevision"], requestSeq=request["requestSeq"], value=None)
            try:
                if studio is None:
                    studio = Studio(sys.argv[1], sys.argv[2], request["projectRevision"])
                response["value"] = studio.dispatch(request)
                response["projectRevision"] = studio.revision
            except Refused as error:
                response["error"] = str(error)
            except Exception:
                response["error"] = "PROJECT_FAILED"
            print(json.dumps(response, allow_nan=False, separators=(",", ":")), flush=True)
            if response.get("error") in ("PROJECT_FAILED", "DATA_CHANGED", "SYNC_FAILED"):
                break
    finally:
        studio = None
        QgsProject.instance().clear()
        app.exitQgis()


if __name__ == "__main__":
    main()
