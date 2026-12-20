"""Generate small GIS inputs and independently read back published Processing files."""

import json
import sys
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr


def create_parcels():
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(3857)
    examples = {
        "parcels": (ogr.wkbPolygon, [
            "POLYGON ((10 10, 60 10, 60 60, 10 60, 10 10))",
            "POLYGON ((70 70, 110 70, 110 110, 70 110, 70 70))",
        ]),
        "samples": (ogr.wkbPoint, ["POINT (15 15)", "POINT (55 55)"]),
    }
    with ogr.GetDriverByName("GPKG").CreateDataSource("parcels.gpkg") as dataset:
        for name, (geometry, wkts) in examples.items():
            layer = dataset.CreateLayer(name, srs, geometry)
            layer.CreateField(ogr.FieldDefn("score", ogr.OFTInteger))
            for score, wkt in enumerate(wkts, 1):
                feature = ogr.Feature(layer.GetLayerDefn())
                feature.SetField("score", score)
                feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
                assert layer.CreateFeature(feature) == ogr.OGRERR_NONE


def inspect(paths):
    results = {}
    for name in paths:
        driver = "GTiff" if name.endswith(".tif") else "GPKG"
        with gdal.OpenEx(name, allowed_drivers=[driver]) as dataset:
            if driver == "GTiff":
                band = dataset.GetRasterBand(1)
                values = band.ReadAsArray()[band.GetMaskBand().ReadAsArray() != 0]
                results[name] = dict(width=dataset.RasterXSize, height=dataset.RasterYSize, bandCount=dataset.RasterCount,
                                     epsg=dataset.GetSpatialRef().GetAuthorityCode(None), grid=dataset.GetGeoTransform(),
                                     validCellCount=int(values.size), minimum=float(values.min()),
                                     maximum=float(values.max()), mean=float(np.mean(values, dtype=np.float64)))
            else:
                assert dataset.GetLayerCount() == 1
                layer = dataset.GetLayer(0)
                schema = layer.GetLayerDefn()
                fields = [schema.GetFieldDefn(i).GetName() for i in range(schema.GetFieldCount())]
                points, envelopes, attributes = [], [], []
                for feature in layer:
                    geometry = feature.GetGeometryRef()
                    assert geometry.IsValid() and not geometry.IsEmpty()
                    envelopes.append(geometry.GetEnvelope())
                    if geometry.GetGeometryType() == ogr.wkbPoint:
                        points.append([geometry.GetX(), geometry.GetY()])
                    attributes.append({field: feature.GetField(field) for field in fields})
                results[name] = dict(featureCount=layer.GetFeatureCount(), layer=layer.GetName(),
                                     geometryType=ogr.GeometryTypeToName(layer.GetGeomType()),
                                     epsg=layer.GetSpatialRef().GetAuthorityCode(None),
                                     points=sorted(points), envelopes=sorted(envelopes), attributes=attributes)
    print(json.dumps(results))


def create_projects():
    from qgis.core import (
        Qgis, QgsApplication, QgsLayoutItemLabel, QgsLayoutItemMap, QgsLayoutPoint, QgsLayoutSize,
        QgsMarkerSymbol, QgsPrintLayout, QgsProject, QgsRectangle, QgsSingleSymbolRenderer, QgsVectorLayer,
    )

    app = QgsApplication([], False)
    app.initQgis()
    path = Path("places.geojson").resolve()
    features = [
        dict(type="Feature", id=fid, properties=dict(name=name, score=score),
             geometry=dict(type="Point", coordinates=coordinates))
        for fid, name, score, coordinates in [
            (42, "center", 10, [10, 20]),
            (9, "southwest", 30, [9.5, 19.5]),
            (11, "east", 20, [10.5, 20.5]),
            (9007199254740993, "northwest", 20, [9.5, 20.5]),
        ]
    ]
    path.write_text(json.dumps(dict(type="FeatureCollection", features=features)), encoding="utf-8")
    project = QgsProject.instance()
    layer = QgsVectorLayer(str(path), "Places", "ogr")
    assert layer.isValid()
    symbol = QgsMarkerSymbol.createSimple(dict(color="40,90,140,255", outline_color="40,90,140,255", size="5"))
    layer.setRenderer(QgsSingleSymbolRenderer(symbol))
    project.setCrs(layer.crs())
    project.addMapLayer(layer)
    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    layout.renderContext().setDpi(96)
    layout.setName("Sheet")
    frame = QgsLayoutItemMap(layout)
    frame.setId("main")
    layout.addLayoutItem(frame)
    frame.attemptResize(QgsLayoutSize(100, 100))
    frame.setCrs(layer.crs())
    frame.setExtent(QgsRectangle(9, 19, 11, 21))
    frame.setLayers([layer])
    frame.setKeepLayerSet(True)
    label = QgsLayoutItemLabel(layout)
    label.setId("heading")
    label.setText("Original heading")
    layout.addLayoutItem(label)
    label.attemptMove(QgsLayoutPoint(110, 5))
    label.attemptResize(QgsLayoutSize(90, 20))
    assert project.layoutManager().addLayout(layout)
    for letter in ("A", "B"):
        project.setTitle(f"Project {letter}")
        assert project.write(str(Path(f"project-{letter.lower()}.qgz").resolve()))
    del frame, label, layout, layer
    project.clear()
    app.exitQgis()
    print(Qgis.QGIS_VERSION)


if __name__ == "__main__":
    gdal.UseExceptions()
    action, *paths = sys.argv[1:]
    if action == "parcels":
        create_parcels()
    elif action == "projects":
        create_projects()
    else:
        inspect(paths)
