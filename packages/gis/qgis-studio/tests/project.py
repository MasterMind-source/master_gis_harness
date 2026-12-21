"""Real QGIS projects with OGR layers and print layouts."""
import json
import sys
from pathlib import Path

from qgis.core import (
    Qgis, QgsApplication, QgsLayoutItemLabel, QgsLayoutItemLegend, QgsLayoutItemMap, QgsLayoutItemScaleBar,
    QgsLayoutPoint, QgsLayoutSize, QgsPrintLayout, QgsProject, QgsRasterLayer, QgsRectangle, QgsReferencedRectangle, QgsVectorLayer,
)

app = QgsApplication([], False, str(Path.cwd() / "profile"))
app.initQgis()
project = QgsProject.instance()
interactive = "--interactive" in sys.argv
no_layout = "--no-layout" in sys.argv
source_dir = Path(sys.argv[1] if len(sys.argv) > 1 and not interactive and not no_layout else ".")
source = (source_dir / "points.geojson").resolve()
features = [dict(type="Feature", id=42, properties={"name": "here"}, geometry=dict(type="Point", coordinates=[10, 20]))]
if interactive:
    features[0]["properties"].update(score=10, group="a")
    features.extend(dict(type="Feature", id=fid, properties=dict(name=name, score=score, group=group),
                         geometry=dict(type="Point", coordinates=position))
                    for fid, name, score, group, position in [
                        (9, "O'Brien", 30, "b", [9.5, 19.5]),
                        (11, "east", 20, "b", [10.5, 20.5]),
                        (9007199254740993, "north", 20, "a", [9.5, 20.5]),
                    ])
    raster_path = Path("cells.asc").absolute()
    raster_path.write_text("ncols 4\nnrows 3\nxllcorner 9\nyllcorner 19\ncellsize 0.5\n"
                           "NODATA_value -9999\n0 1 2 3\n1 2 3 4\n2 3 4 5\n")
    raster = QgsRasterLayer(str(raster_path), "cells", "gdal")
    assert raster.isValid()
    project.addMapLayer(raster)
source.write_text(json.dumps(dict(type="FeatureCollection", features=features)))
layer = QgsVectorLayer(str(source), "places", "ogr")
assert layer.isValid()
if interactive:
    raster.setCrs(layer.crs())
project.setCrs(layer.crs())
project.addMapLayer(layer)
layout = QgsPrintLayout(project)
layout.initializeDefaults()
layout.setName("Sheet 1")
item = QgsLayoutItemMap(layout)
item.setId("main")
layout.addLayoutItem(item)
item.attemptResize(QgsLayoutSize(100, 100))
item.setExtent(QgsRectangle(9, 19, 11, 21))
item.setLayers([layer])
item.setKeepLayerSet(True)
if interactive:
    label = QgsLayoutItemLabel(layout)
    label.setText("Original heading")
    legend = QgsLayoutItemLegend(layout)
    legend.setTitle("Original legend")
    scale_bar = QgsLayoutItemScaleBar(layout)
    scale_bar.setLinkedMap(item)
    scale_bar.setUnits(Qgis.DistanceUnit.Kilometers)
    scale_bar.setUnitsPerSegment(20)
    scale_bar.setUnitLabel("km")
    for element, name, x, y in [(label, "heading", 110, 5), (legend, "legend", 110, 30), (scale_bar, "scale", 110, 85)]:
        element.setId(name)
        layout.addLayoutItem(element)
        element.attemptMove(QgsLayoutPoint(x, y))
        element.attemptResize(QgsLayoutSize(80, 20))
    del element, label, legend, scale_bar, raster
if no_layout:
    project.viewSettings().setDefaultViewExtent(QgsReferencedRectangle(QgsRectangle(7, 18, 13, 22), project.crs()))
else:
    assert project.layoutManager().addLayout(layout)
assert project.write(str(Path("map.qgz").absolute()))
del item, layout, layer
project.clear()
app.exitQgis()
