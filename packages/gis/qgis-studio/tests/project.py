"""A real project with a named map frame and an OGR feature at the centre."""
import sys
from pathlib import Path
from qgis.core import (QgsApplication, QgsLayoutItemMap, QgsLayoutSize, QgsPrintLayout,
                       QgsProject, QgsRectangle, QgsVectorLayer)

app = QgsApplication([], False, str(Path.cwd() / "profile"))
app.initQgis()
project = QgsProject.instance()
source = (Path(sys.argv[1] if len(sys.argv) > 1 else ".") / "points.geojson").resolve()
source.write_text('{"type":"FeatureCollection","features":[{"type":"Feature","id":42,'
                  '"properties":{"name":"here"},"geometry":{"type":"Point","coordinates":[10,20]}}]}')
layer = QgsVectorLayer(str(source), "places", "ogr")
assert layer.isValid()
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
assert project.layoutManager().addLayout(layout)
assert project.write(str(Path("map.qgz").absolute()))
del item, layout, layer
project.clear()
app.exitQgis()
