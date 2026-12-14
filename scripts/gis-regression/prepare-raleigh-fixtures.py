"""Prepare reproducible analysis tiles and independent source values from a USGS DEM."""

import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, ogr

gdal.UseExceptions()
ogr.UseExceptions()
root = Path(sys.argv[1])
dem = gdal.Open(str(root / "dem.tif"))
data = dem.ReadAsArray().astype("float64")
assert data.shape == (96, 96) and np.isfinite(data).all()
assert dem.GetRasterBand(1).GetMaskBand().ReadAsArray().all()
transform = dem.GetGeoTransform()
x0, dx, _, y0, _, dy = transform
with ogr.GetDriverByName("GPKG").CreateDataSource(str(root / "tiles.gpkg")) as db:
    layer = db.CreateLayer("analysis_tiles", dem.GetSpatialRef(), ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn("tile_id", ogr.OFTString))
    expected = {}
    for i in range(2):
        for j in range(2):
            name = f"r{i + 1}c{j + 1}"
            left, right = x0 + j * 48 * dx, x0 + (j + 1) * 48 * dx
            top, bottom = y0 + i * 48 * dy, y0 + (i + 1) * 48 * dy
            polygon = ogr.CreateGeometryFromWkt(
                f"POLYGON (({left} {top}, {right} {top}, {right} {bottom}, {left} {bottom}, {left} {top}))"
            )
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField("tile_id", name)
            feature.SetGeometry(polygon)
            layer.CreateFeature(feature)
            expected[name] = float(
                data[i * 48 : (i + 1) * 48, j * 48 : (j + 1) * 48].mean()
            )
row, col = np.unravel_index(data.argmin(), data.shape)
gdal.Warp(str(root / "geographic.tif"), dem, dstSRS="EPSG:4326", format="GTiff")
gdal.Translate(str(root / "northwest.tif"), dem, srcWin=[0, 0, 48, 48], format="GTiff")
position = {
    "x": x0 + (int(col) + 0.5) * dx,
    "y": y0 + (int(row) + 0.5) * dy,
    "crs": "EPSG:26918",
}
height = float(np.median(data))
oracle = {
    "sourceTransform": transform,
    "tileMeans": expected,
    "lowPoint": position,
    "waterLevel": height,
    "abovePlane": float(np.maximum(data - height, 0).sum() * dx * -dy),
    "belowPlane": float(np.maximum(height - data, 0).sum() * dx * -dy),
    "range": [float(data.min()), float(data.max())],
    "cells": int(data.size),
}
with ogr.GetDriverByName("GPKG").CreateDataSource(
    str(root / "elevation-samples.gpkg")
) as db:
    layer = db.CreateLayer("samples", dem.GetSpatialRef(), ogr.wkbPoint)
    layer.CreateField(ogr.FieldDefn("elevation_m", ogr.OFTReal))
    for y in (12, 36, 60, 84):
        for x in (12, 36, 60, 84):
            point = ogr.Geometry(ogr.wkbPoint)
            point.AddPoint_2D(x0 + (x + 0.5) * dx, y0 + (y + 0.5) * dy)
            sample = ogr.Feature(layer.GetLayerDefn())
            sample.SetField("elevation_m", float(data[y, x]))
            sample.SetGeometry(point)
            layer.CreateFeature(sample)
(root / "oracle.json").write_text(json.dumps(oracle, indent=2) + "\n")
