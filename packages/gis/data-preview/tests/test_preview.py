"""Focused real decoder and TypeScript safety checks; no network or shared paths."""
import os
import sqlite3
from pathlib import Path
import subprocess
import sys
import numpy as np
from PIL import Image
from osgeo import gdal, ogr, osr


def test_preview(tmp_path):
    gdal.UseExceptions()
    root = tmp_path / "workspace"
    root.mkdir()
    Image.new("RGB", (64, 32), "blue").save(root / "tiny.png")
    Image.new("RGB", (64, 32), "red").save(root / "tiny.jpg")
    (root / "bad.png").write_text("not png")
    (root / "link.png").symlink_to(root / "tiny.png")
    with (root / "big.png").open("wb") as stream:
        stream.truncate(16 * 1024 * 1024 + 1)
    for name, size, dtype in [("tiny.tif", 64, gdal.GDT_Byte), ("float.tif", 64, gdal.GDT_Float32), ("huge.tif", 4001, gdal.GDT_Byte)]:
        ds = gdal.GetDriverByName("GTiff").Create(str(root / name), size, size, 1, dtype, options=["COMPRESS=DEFLATE"])
        ds.GetRasterBand(1).Fill(100)
        ds = None
    for name, values, dtype, nodata, masked in [
        ("float.tif", [[-2.5, 0], [2.5, 7.5]], gdal.GDT_Float32, None, False),
        ("int.tif", [[-100, 0], [100, 300]], gdal.GDT_Int16, None, False),
        ("nodata.tif", [[-999, 10], [20, 30]], gdal.GDT_Float32, -999, False),
        ("mask.tif", [[999, 10], [20, 30]], gdal.GDT_Float32, None, True),
        ("nonfinite.tif", [[float("nan"), float("inf")], [10, 20]], gdal.GDT_Float64, float("nan"), False),
        ("invalid.tif", [[float("nan"), float("inf")], [-float("inf"), float("nan")]], gdal.GDT_Float64, None, False),
        ("constant.tif", [[5, 5], [5, 5]], gdal.GDT_Int16, None, False),
    ]:
        ds = gdal.GetDriverByName("GTiff").Create(str(root / name), 2, 2, 3, dtype)
        band = ds.GetRasterBand(1)
        band.WriteArray(np.array(values))
        ds.GetRasterBand(2).Fill(250)
        ds.GetRasterBand(3).Fill(100)
        if nodata is not None:
            band.SetNoDataValue(nodata)
        if masked:
            gdal.SetConfigOption("GDAL_TIFF_INTERNAL_MASK", "YES")
            band.CreateMaskBand(gdal.GMF_PER_DATASET)
            band.GetMaskBand().WriteArray(np.array([[0, 255], [255, 255]], dtype=np.uint8))
        ds = None
    for name, count, mixed in [("tiny.gpkg", 2, False), ("many.gpkg", 2001, False), ("mixed.gpkg", 1, True)]:
        ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(root / name))
        for i in range(2 if mixed else 1):
            srs = osr.SpatialReference()
            srs.ImportFromEPSG(4326 if i == 0 else 3857)
            layer = ds.CreateLayer("points" + str(i), srs, ogr.wkbPoint)
            layer.CreateField(ogr.FieldDefn("label", ogr.OFTString))
            layer.StartTransaction()
            for j in range(count):
                feature = ogr.Feature(layer.GetLayerDefn())
                geometry = ogr.Geometry(ogr.wkbPoint)
                geometry.AddPoint_2D(j / 100, j / 100)
                feature.SetGeometry(geometry)
                feature.SetField("label", "sample")
                layer.CreateFeature(feature)
            layer.CommitTransaction()
        ds = None

    for name, epsg in [("projected.gpkg", 26918), ("unreferenced.gpkg", None)]:
        ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(root / name))
        srs = osr.SpatialReference() if epsg else None
        if srs:
            srs.ImportFromEPSG(epsg)
        layer = ds.CreateLayer("points", srs, ogr.wkbPoint)
        layer.CreateField(ogr.FieldDefn("index", ogr.OFTInteger))
        layer.StartTransaction()
        for i in range(250):
            f = ogr.Feature(layer.GetLayerDefn())
            f.SetFID(i + 1)
            f.SetField("index", i)
            point = ogr.Geometry(ogr.wkbPoint)
            point.AddPoint_2D(500000 + i, 4400000)
            f.SetGeometry(point)
            layer.CreateFeature(f)
        layer.CommitTransaction()
        ds = None
    ds = gdal.GetDriverByName("GTiff").Create(str(root / "rgb.tif"), 8, 8, 3, gdal.GDT_Byte)
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(26918)
    ds.SetSpatialRef(srs)
    ds.SetGeoTransform([500000, 10, 0, 4400000, 0, -10])
    for i in range(1, 4):
        values = (np.arange(64, dtype=np.uint8).reshape(8, 8) * i)
        ds.GetRasterBand(i).WriteArray(values)
        ds.GetRasterBand(i).SetNoDataValue(0)
    ds = None

    source = gdal.OpenEx(str(root / "tiny.gpkg"), gdal.OF_VECTOR)
    for driver, suffix in [("GeoJSON", "geojson"), ("FlatGeobuf", "fgb")]:
        product = gdal.VectorTranslate(str(root / ("tiny." + suffix)), source, format=driver)
        product = None
    source = None
    (root / "large.gpkg").write_bytes((root / "many.gpkg").read_bytes())
    with sqlite3.connect(root / "large.gpkg") as connection:
        connection.execute("CREATE TABLE payload (value BLOB)")
        connection.execute("INSERT INTO payload VALUES (zeroblob(19000000))")
    (root / "busy.gpkg").write_bytes((root / "tiny.gpkg").read_bytes())
    (root / "busy.gpkg-wal").touch()
    repo = Path(__file__).resolve().parents[4]
    result = subprocess.run(["node", "--import", "tsx/esm", str(Path(__file__).with_name("preview.check.ts")), str(root), sys.executable], cwd=repo, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout)


def test_native_provider():
    repo = Path(__file__).resolve().parents[4]
    result = subprocess.run(["node", "--import", "tsx/esm", str(Path(__file__).with_name("native.check.ts")), sys.executable], cwd=repo, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout)
