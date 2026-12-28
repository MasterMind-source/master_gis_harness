import hashlib
import json
import re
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


def assert_diagnostic(diagnostic, code, message, root):
    assert diagnostic == {"success": False, "code": code, "message": message}
    assert str(root) not in message
    assert not re.search(r"/home/|/(?:var/)?tmp/|/output/|[A-Za-z]:\\", message)


def test_info_and_translate_preserve_source(tmp_path):
    raster(tmp_path)
    before = hashlib.sha256((tmp_path / "input.tif").read_bytes()).hexdigest()
    info = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.info.raster", "input": "input.tif"}))
    assert info["info"] == {"width": 3, "height": 2, "bandCount": 1, "driver": "GTiff", "crs": "EPSG:4326"}
    result = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.translate.raster", "input": "input.tif", "output": "translated.tif", "format": "GTiff"}))
    assert result["outputs"][0]["path"] == "translated.tif"
    assert gdal.Open(str(tmp_path / "translated.tif")).RasterXSize == 3
    assert hashlib.sha256((tmp_path / "input.tif").read_bytes()).hexdigest() == before


def test_custom_crs_hides_host_path_in_success_receipt(tmp_path):
    private = tmp_path / "private survey.prj"
    ref = osr.SpatialReference()
    ref.SetLocalCS(f"Survey {private}")
    ref.SetLinearUnits("metre", 1)
    with gdal.GetDriverByName("VRT").Create(str(tmp_path / "input.vrt"), 1, 1, 1) as dataset:
        dataset.SetSpatialRef(ref)
    receipt = backend.run_request(job(tmp_path, {"algorithm_id": "gdal.info.raster", "input": "input.vrt"}))
    assert receipt["success"]
    assert receipt["input"]["path"] == "input.vrt"
    assert "Survey [redacted]" in receipt["info"]["crs"]
    assert str(tmp_path) not in json.dumps(receipt)
    assert "private survey.prj" not in json.dumps(receipt)
    assert backend.public_crs("EPSG:32654") == "EPSG:32654"
    wkt = 'PROJCS["WGS 84 / UTM zone 54N",AUTHORITY["EPSG","32654"]]'
    assert backend.public_crs(wkt) == wkt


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


@pytest.mark.parametrize("algorithm, overrides, code, message", [
    ("gdal.translate.raster", {"input": "../input.tif"}, "PATH_DENIED",
     "Path: use a portable workspace-relative input such as `data/input.tif`."),
    ("gdal.translate.raster", {"input": "missing.tif"}, "NOT_FOUND",
     "Path: use an existing regular file for input, such as `data/input.tif`."),
    ("gdal.translate.raster", {"output": "missing/result.tif"}, "PATH_DENIED",
     "Path: use an existing workspace directory for output, such as in `out/result.tif`."),
    ("gdal.translate.raster", {"format": "GPKG"}, "PARAMETER_UNSUPPORTED",
     "Format: set format to GTiff, for example with output `out/result.tif`."),
    ("gdal.translate.raster", {"input": "broken.tif"}, "FORMAT_UNSUPPORTED",
     "Format: use a readable raster such as GeoTIFF in `data/input.tif`."),
    ("ogr.translate.vector", {"input": "broken.gpkg", "layer": "points"}, "FORMAT_UNSUPPORTED",
     "Format: use a readable vector dataset such as GeoPackage in `data/input.gpkg`."),
    ("ogr.translate.vector", {}, "LAYER_REQUIRED",
     "Layer: set layer to an exact input layer name such as roads."),
    ("ogr.translate.vector", {"layer": "missing"}, "LAYER_REQUIRED",
     "Layer: set layer to a name present in the input dataset."),
    ("gdal.warp.raster", {"resampling": "near"}, "CRS_REQUIRED",
     "Parameter target_crs: supply an EPSG identifier such as EPSG:3857."),
    ("gdal.warp.raster", {"target_crs": "EPSG:3857", "resampling": ["near"]}, "PARAMETER_UNSUPPORTED",
     "Parameter resampling: use near, bilinear or cubic."),
    ("gdal.translate.raster", {"bands": [2]}, "PARAMETER_UNSUPPORTED",
     "Parameter bands: select band numbers present in input, starting at 1."),
])
def test_legacy_worker_reports_actionable_errors(tmp_path, capfd, monkeypatch, algorithm, overrides, code, message):
    is_vector = algorithm.startswith("ogr.")
    if is_vector:
        vector(tmp_path)
        (tmp_path / "broken.gpkg").write_bytes(b"not a vector dataset")
    else:
        raster(tmp_path)
        (tmp_path / "broken.tif").write_bytes(b"not a raster")
    payload = {"algorithm_id": algorithm, "input": "input.gpkg" if is_vector else "input.tif",
               "output": "out.gpkg" if is_vector else "out.tif", "format": "GPKG" if is_vector else "GTiff", **overrides}
    job_file = tmp_path / "job.json"
    job_file.write_text(json.dumps(job(tmp_path, payload)))
    monkeypatch.setattr(sys, "argv", ["backend.py", "--job", str(job_file)])
    backend.main()
    captured = capfd.readouterr()
    assert_diagnostic(json.loads(captured.out), code, message, tmp_path)
    assert str(tmp_path) not in captured.err
    assert not (tmp_path / payload["output"]).exists()


def test_recipe_worker_distinguishes_path_format_layer_and_parameter(tmp_path, monkeypatch, capfd):
    stage = tmp_path / "staged"
    stage.mkdir()
    definitions = Path(backend.__file__).with_name("recipes.json").read_bytes()
    (stage / "recipes.json").write_bytes(definitions)
    digest = hashlib.sha256(definitions).hexdigest()
    raster(tmp_path)
    vector(tmp_path)
    (tmp_path / "broken.tif").write_bytes(b"not a raster")
    write = {"algorithm_id": "gdal.translate.raster", "input": "input.tif", "output": "out.tif"}
    clip = {"algorithm_id": "gdal.cutline.raster", "input": "input.tif", "output": "out.tif", "cutline": "input.gpkg"}
    run_recipe = backend.run_recipe
    monkeypatch.setattr(backend, "run_recipe", lambda data: run_recipe(data, stage))
    job_file = tmp_path / "job.json"
    monkeypatch.setattr(sys, "argv", ["backend.py", "--job", str(job_file)])
    for request, code, message in (
        ({**write, "input": str(tmp_path / "input.tif")}, "PATH_DENIED",
         "Path: use a portable workspace-relative input such as `data/input.tif`."),
        ({**write, "input": "input.gpkg"}, "PATH_DENIED",
         "Format: use GTiff for input with a matching extension, such as `data/input.tif`."),
        ({**write, "input": "broken.tif"}, "FORMAT_UNSUPPORTED",
         "Format: use a readable single-file GeoTIFF such as `data/input.tif`."),
        ({**clip, "cutlineLayer": "missing"}, "LAYER_REQUIRED",
         "Layer: set cutlineLayer to a name present in the GeoPackage."),
        ({**clip, "cutlineLayer": "points"}, "FORMAT_UNSUPPORTED",
         "Layer: choose a nonempty polygon cutline layer with a declared CRS."),
        ({**write, "params": {"band": 2}}, "INVALID_PARAMETERS",
         "Parameter band: select a band present in input, starting at 1."),
        ({**write, "params": {"band": str(tmp_path / "input.tif")}}, "INVALID_PARAMETERS",
         "Parameters: use the selected recipe parameter names, types and bounds."),
    ):
        data = job(tmp_path, request)
        data["recipeJob"] = {
            "selection": {"params": request.get("params", {})}, "builtinDigest": digest, "assetSnapshotDigest": digest,
            "recipeSha256": digest, "fallback": request["algorithm_id"], "algorithm": request["algorithm_id"],
            "values": request.get("params", {}),
        }
        job_file.write_text(json.dumps(data))
        backend.main()
        captured = capfd.readouterr()
        assert_diagnostic(json.loads(captured.out), code, message, tmp_path)
        assert str(tmp_path) not in captured.err
        assert not (tmp_path / request["output"]).exists()


def test_existing_output_is_not_overwritten(tmp_path):
    raster(tmp_path)
    (tmp_path / "out.tif").write_bytes(b"keep")
    with pytest.raises(backend.Refusal) as error:
        backend.run_request(job(tmp_path, {"algorithm_id": "gdal.translate.raster", "input": "input.tif", "output": "out.tif", "format": "GTiff"}))
    assert error.value.code == "OUTPUT_EXISTS"
    assert str(error.value) == "Path: choose an unused output such as `out/result.tif`."
    assert (tmp_path / "out.tif").read_bytes() == b"keep"
