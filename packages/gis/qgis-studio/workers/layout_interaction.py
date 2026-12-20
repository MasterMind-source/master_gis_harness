"""Inspect and edit print items on the owning Qt thread."""
from qgis.core import (
    Qgis, QgsLayoutItem, QgsLayoutItemLabel, QgsLayoutItemLegend, QgsLayoutItemMap,
    QgsLayoutItemPage, QgsLayoutItemScaleBar, QgsLayoutPoint, QgsLayoutSize, QgsRectangle,
)

from layer_interaction import bounded_text, bounds, require


_MM = Qgis.LayoutUnit.Millimeters


def _item_id(item):
    return item.uuid().strip("{}")


def _item_geometry(item):
    converter = item.layout().renderContext().measurementConverter()
    return converter.convert(item.positionWithUnits(), _MM), converter.convert(item.sizeWithUnits(), _MM)


def _item_state(item):
    position, size = _item_geometry(item)
    state = dict(itemId=_item_id(item), name=bounded_text(item.id(), 512), type=item.type(),
                 xMm=position.x(), yMm=position.y(), widthMm=size.width(), heightMm=size.height(),
                 rotation=item.itemRotation(), visible=item.isVisible())
    if isinstance(item, QgsLayoutItemLabel):
        fmt = item.textFormat()
        unit = fmt.sizeUnit()
        font_size = fmt.size()
        if unit == Qgis.RenderUnit.Millimeters:
            font_size *= 72 / 25.4
        elif unit == Qgis.RenderUnit.Pixels:
            font_size *= 72 / item.layout().renderContext().dpi()
        elif unit != Qgis.RenderUnit.Points:
            font_size = fmt.font().pointSizeF()
        return dict(state, kind="label", text=bounded_text(item.text(), 2048), fontSize=font_size)
    if isinstance(item, QgsLayoutItemMap):
        return dict(state, kind="map", extent=bounds(item.extent()), scale=item.scale())
    if isinstance(item, QgsLayoutItemLegend):
        return dict(state, kind="legend", title=bounded_text(item.title(), 256))
    if isinstance(item, QgsLayoutItemScaleBar):
        return dict(state, kind="scalebar", title=bounded_text(item.unitLabel(), 256))
    return dict(state, kind="other")


def inspect_layout(layout):
    items = [item for item in layout.items() if isinstance(item, QgsLayoutItem) and not isinstance(item, QgsLayoutItemPage)]
    require(len(items) <= 1000)
    return dict(items=[_item_state(item) for item in items])


def update_layout_item(layout, params):
    item = layout.itemByUuid("{" + params["itemId"] + "}")
    require(item is not None and not isinstance(item, QgsLayoutItemPage))
    changes = params["changes"]
    label = isinstance(item, QgsLayoutItemLabel)
    map_item = isinstance(item, QgsLayoutItemMap)
    legend = isinstance(item, QgsLayoutItemLegend)
    scale_bar = isinstance(item, QgsLayoutItemScaleBar)
    require(label or not ({"text", "fontSize"} & changes.keys()))
    require(map_item or not ({"extent", "scale"} & changes.keys()))
    require(legend or scale_bar or "title" not in changes)
    require("scale" not in changes or item.scale() > 0)

    position, size = _item_geometry(item)
    if "rotation" in changes:
        item.setItemRotation(changes["rotation"], False)
    if "widthMm" in changes or "heightMm" in changes:
        item.attemptResize(QgsLayoutSize(changes.get("widthMm", size.width()), changes.get("heightMm", size.height()), _MM))
    if "xMm" in changes or "yMm" in changes:
        item.attemptMove(QgsLayoutPoint(changes.get("xMm", position.x()), changes.get("yMm", position.y()), _MM))
    if "visible" in changes:
        item.setVisibility(changes["visible"])
    if "text" in changes:
        item.setMode(QgsLayoutItemLabel.ModeFont)
        item.setText(changes["text"])
    if "fontSize" in changes or "text" in changes:
        fmt = item.textFormat()
        if "fontSize" in changes:
            fmt.setSizeUnit(Qgis.RenderUnit.Points)
            fmt.setSize(changes["fontSize"])
        if "text" in changes:
            fmt.setAllowHtmlFormatting(False)
        item.setTextFormat(fmt)
    if "extent" in changes:
        item.zoomToExtent(QgsRectangle(*changes["extent"]))
    if "scale" in changes:
        item.setScale(changes["scale"])
    if "title" in changes:
        if legend:
            item.setTitle(changes["title"])
        else:
            item.setUnitLabel(changes["title"])
    item.refresh()
    item.update()
    return dict(item=_item_state(item))
