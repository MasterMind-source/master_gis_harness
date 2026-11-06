"""Focused real decoder and TypeScript safety checks; no network or shared paths."""
import os
from pathlib import Path
import subprocess
import sys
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
    ds = gdal.GetDriverByName("GTiff").Create(str(root / "mixedbands.tif"), 16, 16, 4, gdal.GDT_Float32)
    ds = None
    for name, count, mixed in [("tiny.gpkg", 2, False), ("many.gpkg", 2001, False), ("mixed.gpkg", 1, True)]:
        ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(root / name))
        for i in range(2 if mixed else 1):
            srs = osr.SpatialReference()
            srs.ImportFromEPSG(4326 if i == 0 else 3857)
            layer = ds.CreateLayer("points" + str(i), srs, ogr.wkbPoint)
            layer.StartTransaction()
            for j in range(count):
                feature = ogr.Feature(layer.GetLayerDefn())
                geometry = ogr.Geometry(ogr.wkbPoint)
                geometry.AddPoint_2D(j / 100, j / 100)
                feature.SetGeometry(geometry)
                layer.CreateFeature(feature)
            layer.CommitTransaction()
        ds = None
    (root / "busy.gpkg").write_bytes((root / "tiny.gpkg").read_bytes())
    (root / "busy.gpkg-wal").touch()
    repo = Path(__file__).resolve().parents[4]
    result = subprocess.run([str(repo / "node_modules/.bin/tsx"), str(Path(__file__).with_name("preview.check.ts")), str(root), sys.executable], cwd=repo, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout)


def test_native_provider():
    repo = Path(__file__).resolve().parents[4]
    result = subprocess.run([str(repo / "node_modules/.bin/tsx"), str(Path(__file__).with_name("native.check.ts")), sys.executable], cwd=repo, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout)
