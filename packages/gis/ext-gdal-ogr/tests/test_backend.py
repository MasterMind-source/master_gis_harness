import hashlib
import json
import sys
from pathlib import Path

import pytest
from osgeo import gdal, ogr, osr

sys.path.insert(0, str(Path(__file__).parents[1] / "src"))
import backend


def job(root, request):
    return {
        "tool": backend.TOOL,
        "request": request,
        "root": str(root),
        "limits": {
            "python": "/usr/bin/python3", "workspaceRoot": str(root), "gdalVersion": gdal.VersionInfo("RELEASE_NAME"),
            "maxFileBytes": 16_777_216, "maxFeatures": 1000, "maxCells": 10000, "maxOutputBytes": 16_777_216,
            "memoryBytes": 1_073_741_824, "timeoutMs": 30_000,
        },
        "context": {"sessionId": "session-fixture", "callId": "call-fixture"},
    }


def raster(root, name="input.tif"):
    ds = gdal.GetDriverByName("GTiff").Create(str(root / name), 3, 2, 1, gdal.GDT_Int16)
    srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
    ds.SetProjection(srs.ExportToWkt()); ds.SetGeoTransform((120, 0.1, 0, 30, 0, -0.1))
    ds.GetRasterBand(1).WriteRaster(0, 0, 3, 2, (1).to_bytes(2, "little", signed=True) * 6)
    ds = None


def vector(root):
    ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(root / "input.gpkg"))
    srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
    layer = ds.CreateLayer("points", srs, ogr.wkbPoint)
    layer.CreateField(ogr.FieldDefn("label", ogr.OFTString))
    for index in range(3):
        feature = ogr.Feature(layer.GetLayerDefn()); feature.SetField("label", f"p{index}")
        geometry = ogr.Geometry(ogr.wkbPoint); geometry.AddPoint(120 + index, 30 + index)
        feature.SetGeometry(geometry); layer.CreateFeature(feature)
    ds = None


def test_info_and_translate_preserve_source(tmp_path):
    raster(tmp_path)
    before = hashlib.sha256((tmp_path / "input.tif").read_bytes()).hexdigest()
    info = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.info.raster", "input": "input.tif"}))
    assert info["info"] == {"width": 3, "height": 2, "bandCount": 1, "driver": "GTiff", "crs": "EPSG:4326"}
    result = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.translate.raster", "input": "input.tif", "output": "translated.tif", "format": "GTiff"}))
    assert result["outputs"][0]["path"] == "translated.tif"
    assert gdal.Open(str(tmp_path / "translated.tif")).RasterXSize == 3
    assert hashlib.sha256((tmp_path / "input.tif").read_bytes()).hexdigest() == before


def test_warp_requires_explicit_crs_and_reprojects(tmp_path):
    raster(tmp_path)
    result = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.warp.raster", "input": "input.tif", "output": "warped.tif", "format": "GTiff", "target_crs": "EPSG:3857", "resampling": "near"}))
    assert result["outputs"][0]["detectedFormat"] == "GTiff"
    dataset = gdal.Open(str(tmp_path / "warped.tif"))
    assert "3857" in dataset.GetProjection()


def test_vector_layer_translation_and_readback(tmp_path):
    vector(tmp_path)
    result = backend.run_request(job(tmp_path, {"algorithm_id": "ogr.translate.vector", "input": "input.gpkg", "layer": "points", "output": "out.gpkg", "format": "GPKG"}))
    assert result["info"]["featureCount"] == 3
    dataset = ogr.Open(str(tmp_path / "out.gpkg"))
    assert dataset.GetLayerByName("points").GetFeatureCount() == 3


@pytest.mark.parametrize("request", [
    {"algorithm_id": "gdal.warp.raster", "input": "input.tif", "output": "out.tif", "format": "GTiff", "resampling": "near"},
    {"algorithm_id": "ogr.translate.vector", "input": "input.gpkg", "output": "out.gpkg", "format": "GPKG"},
    {"algorithm_id": "gdal.translate.raster", "input": "../input.tif", "output": "out.tif", "format": "GTiff"},
])
def test_invalid_requests_fail_closed(tmp_path, request):
    raster(tmp_path)
    with pytest.raises(backend.Refusal):
        backend.run_request(job(tmp_path, request))
    assert not (tmp_path / "out.tif").exists()


def test_existing_output_is_not_overwritten(tmp_path):
    raster(tmp_path)
    (tmp_path / "out.tif").write_bytes(b"keep")
    with pytest.raises(backend.Refusal) as error:
        backend.run_request(job(tmp_path, {"algorithm_id": "gdal.translate.raster", "input": "input.tif", "output": "out.tif", "format": "GTiff"}))
    assert error.value.code == "OUTPUT_EXISTS"
    assert (tmp_path / "out.tif").read_bytes() == b"keep"
