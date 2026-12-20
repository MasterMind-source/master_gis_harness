"""Apply checked registry XML in offscreen QGIS using data-only rendering settings."""

from xml.etree import ElementTree as ET

from qgis.PyQt.QtXml import QDomDocument
from qgis.core import (QgsLayoutItemLabel, QgsLayoutItemRegistry, QgsMapLayer, QgsPrintLayout, QgsReadWriteContext)


def template_layout(project, content):
    """Load a static print template with no picture/HTML items, stored sources or active expressions."""
    root = ET.fromstring(content)
    item_type = QgsLayoutItemRegistry.ItemType
    allowed = {item_type.LayoutPage, item_type.LayoutMap, item_type.LayoutLabel, item_type.LayoutLegend,
               item_type.LayoutShape, item_type.LayoutPolygon, item_type.LayoutPolyline,
               item_type.LayoutScaleBar, item_type.LayoutGroup}
    if any(root.iter("LayoutMultiFrame")):
        raise ValueError("Template contains a multi-frame item")
    for item in root.iter("LayoutItem"):
        if int(item.get("type", "-1")) not in allowed or item.get("htmlState", "0") != "0":
            raise ValueError("Template contains an unsupported layout item")
    for node in root.iter():
        for key in ("source", "sourceUri", "dataSource"):
            if key in node.attrib:
                node.set(key, "")
    # Atlas coverage, filters and ordering are supplied by the caller.
    for node in root.findall("Atlas"):
        root.remove(node)
    dom = QDomDocument()
    if not dom.setContent(ET.tostring(root, encoding="utf-8"))[0]:
        raise ValueError("Qt refused the template")
    layout = QgsPrintLayout(project)
    _, ok = layout.loadFromTemplate(dom, QgsReadWriteContext())
    if any(isinstance(item, QgsLayoutItemLabel) and item.mode() == QgsLayoutItemLabel.Mode.ModeHtml
           for item in layout.items()):
        raise ValueError("Template contains an HTML label")
    if not ok or layout.pageCollection().pageCount() == 0:
        raise ValueError("QGIS refused the template")
    return layout


def apply_qml(layer, path):
    """Apply a reviewed renderer and leave unrelated layer settings intact."""
    _, ok = layer.loadNamedStyle(str(path.absolute()), categories=QgsMapLayer.StyleCategory.Symbology)
    if not ok:
        raise ValueError("QGIS refused the style")
