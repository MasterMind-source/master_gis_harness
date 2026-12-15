"""Independent read-back, no-loss refusal and publication tests with real GDAL."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import struct

from osgeo import gdal, ogr, osr
import pytest

spec = importlib.util.spec_from_file_location("converter_backend", Path(__file__).parents[1] / "src/backend.py")
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)


def request(profile, path, layer=None, stem="converted", output="output"):
    item = {"id": "item", "profile": profile, "input": path, "outputStem": stem}
    if layer is not None:
        item["layer"] = layer
    return {"items": [item], "outputDir": output, "lossPolicy": "reject", "failurePolicy": "atomic_batch"}


def vector(root, driver="GeoJSON", filename="input.geojson", layer="points"):
    path = root / filename
    ds = ogr.GetDriverByName(driver).CreateDataSource(str(path))
    ref = osr.SpatialReference()
    ref.ImportFromEPSG(4326)
    ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    lyr = ds.CreateLayer(layer, ref, ogr.wkbPoint)
    lyr.CreateField(ogr.FieldDefn("label", ogr.OFTString))
    lyr.CreateField(ogr.FieldDefn("number", ogr.OFTInteger))
    for i in range(3):
        feat = ogr.Feature(lyr.GetLayerDefn())
        feat.SetFID(i + 1)
        feat.SetField("label", "地点" + str(i))
        feat.SetField("number", i + 3)
        geom = ogr.Geometry(ogr.wkbPoint)
        geom.AddPoint_2D(12.123456789012345 + i, 45.123456789012345)
        feat.SetGeometry(geom)
        lyr.CreateFeature(feat)
    ds = None
    return path


def raster(root, driver="GTiff", filename="input.tif"):
    ds = gdal.GetDriverByName(driver).Create(str(root / filename), 5, 4, 1, gdal.GDT_Int16)
    ref = osr.SpatialReference()
    ref.ImportFromEPSG(32650)
    ds.SetProjection(ref.ExportToWkt())
    ds.SetGeoTransform((500000, 30, 0, 4000000, 0, -30))
    band = ds.GetRasterBand(1)
    band.SetNoDataValue(-9999)
    values = [-9999] + list(range(-8, 11))
    band.WriteRaster(0, 0, 5, 4, struct.pack("=20h", *values))
    ds = None
    # Synthetic source must not depend on PAM.
    return values


def run(root, args):
    return backend.run_batch(args, str(root), "session-fixture", "call-fixture")


@pytest.mark.parametrize("profile,driver,filename", [
    ("vector_geojson_to_gpkg", "GeoJSON", "input.geojson"),
    ("vector_gpkg_to_geojson", "GPKG", "input.gpkg"),
])
def test_vector_full_roundtrip_and_receipt(tmp_path, profile, driver, filename):
    vector(tmp_path, driver, filename)
    result = run(tmp_path, request(profile, filename, "points"))
    assert result["success"] is True
    assert result["sessionId"] == "session-fixture"
    assert result["callId"] == "call-fixture"
    assert result["scientificValidation"] == "UNVERIFIED"
    item = result["items"][0]
    assert item["sourceMetadata"]["featureCount"] == 3
    ds = ogr.Open(str(tmp_path / item["outputFiles"][0]["path"]))
    lyr = ds.GetLayer(0)
    assert [(f.GetFID(), f.GetField("label"), f.GetField("number")) for f in lyr] == [(i + 1, "地点" + str(i), i + 3) for i in range(3)]
    for record in item["inputFiles"] + item["outputFiles"]:
        data = (tmp_path / record["path"]).read_bytes()
        assert hashlib.sha256(data).hexdigest() == record["sha256"]
        assert len(data) == record["sizeBytes"]
    assert json.loads((tmp_path / "output/receipt.json").read_text()) == result
    assert not list(tmp_path.glob(".gis-convert-*"))


@pytest.mark.parametrize("profile,driver,filename", [
    ("raster_gtiff_to_envi", "GTiff", "input.tif"),
    ("raster_envi_to_gtiff", "ENVI", "input.dat"),
])
def test_raster_exact_samples_georeference_and_nodata(tmp_path, profile, driver, filename):
    values = raster(tmp_path, driver, filename)
    result = run(tmp_path, request(profile, filename))
    output = tmp_path / result["items"][0]["outputFiles"][0]["path"]
    ds = gdal.Open(str(output))
    assert struct.unpack("=20h", ds.GetRasterBand(1).ReadRaster()) == tuple(values)
    assert ds.GetGeoTransform() == (500000, 30, 0, 4000000, 0, -30)
    assert ds.GetRasterBand(1).GetNoDataValue() == -9999
    assert result["items"][0]["qc"]["status"] == "PASS"


@pytest.mark.parametrize("path", ["/etc/passwd", "../input.geojson", "a/../b.geojson", "a//b.geojson", "a\\b.geojson", "/vsimem/x.geojson", "https://x.geojson", "a\0.geojson"])
def test_paths_fail_closed(tmp_path, path):
    with pytest.raises(backend.Refusal):
        run(tmp_path, request("vector_geojson_to_gpkg", path, "points"))
    assert not (tmp_path / "output").exists()


def test_symlink_input_and_parent_rejected(tmp_path):
    vector(tmp_path)
    (tmp_path / "link.geojson").symlink_to(tmp_path / "input.geojson")
    (tmp_path / "alias").symlink_to(tmp_path, target_is_directory=True)
    for name in ("link.geojson", "alias/input.geojson"):
        with pytest.raises(backend.Refusal) as error:
            run(tmp_path, request("vector_geojson_to_gpkg", name, "points"))
        assert error.value.code == "PATH_DENIED"


def test_batch_rolls_back_first_success_when_second_fails(tmp_path):
    vector(tmp_path)
    args = request("vector_geojson_to_gpkg", "input.geojson", "points")
    args["items"].append({"id": "bad", "profile": "vector_geojson_to_gpkg", "input": "missing.geojson", "outputStem": "second", "layer": "points"})
    with pytest.raises(backend.Refusal):
        run(tmp_path, args)
    assert not (tmp_path / "output").exists()
    assert not list(tmp_path.glob(".gis-convert-*"))


def test_existing_output_untouched(tmp_path):
    vector(tmp_path)
    (tmp_path / "output").mkdir()
    (tmp_path / "output/sentinel").write_text("keep")
    with pytest.raises(backend.Refusal, match="already exists") as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points"))
    assert error.value.code == "OUTPUT_EXISTS"
    assert (tmp_path / "output/sentinel").read_text() == "keep"


def test_envi_missing_header_refused(tmp_path):
    raster(tmp_path, "ENVI", "input.dat")
    (tmp_path / "input.hdr").unlink()
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("raster_envi_to_gtiff", "input.dat"))
    assert error.value.code == "INPUT_GROUP_INCOMPLETE"


def test_multilayer_will_not_be_silently_discarded(tmp_path):
    vector(tmp_path, "GPKG", "input.gpkg")
    ds = ogr.Open(str(tmp_path / "input.gpkg"), 1)
    ds.CreateLayer("extra", None, ogr.wkbPoint)
    ds = None
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_gpkg_to_geojson", "input.gpkg", "points"))
    assert error.value.code == "LOSS_NOT_ALLOWED"


def test_qc_corruption_prevents_publication(tmp_path, monkeypatch):
    vector(tmp_path)
    real = backend.compare
    def corrupt(left, right):
        right["rows"][0]["values"][0] = "corrupt"
        real(left, right)
    monkeypatch.setattr(backend, "compare", corrupt)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points"))
    assert error.value.code == "OUTPUT_QC_FAILED"
    assert not (tmp_path / "output").exists()


def test_source_change_prevents_publication(tmp_path, monkeypatch):
    vector(tmp_path)
    real = backend.verify_sources
    def changed(records, handles):
        with (tmp_path / "input.geojson").open("a") as f:
            f.write(" ")
        real(records, handles)
    monkeypatch.setattr(backend, "verify_sources", changed)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points"))
    assert error.value.code == "INPUT_CHANGED"
    assert not (tmp_path / "output").exists()


def test_file_feature_cell_budgets(tmp_path):
    vector(tmp_path)
    limits = dict(backend.DEFAULT_LIMITS, maxFileBytes=1)
    with pytest.raises(backend.Refusal) as error:
        backend.run_batch(request("vector_geojson_to_gpkg", "input.geojson", "points"), str(tmp_path), "session", "call", limits)
    assert error.value.code == "BUDGET_EXCEEDED"

@pytest.mark.parametrize("sample_type,packing", [(gdal.GDT_Byte,"B"),(gdal.GDT_UInt16,"H"),(gdal.GDT_Int16,"h"),(gdal.GDT_Float32,"f")])
@pytest.mark.parametrize("driver,profile,filename", [("GTiff","raster_gtiff_to_envi","input.tif"),("ENVI","raster_envi_to_gtiff","input.dat")])
def test_raster_common_subset_multiband_zero_and_exact_values(tmp_path, sample_type, packing, driver, profile, filename):
    ds = gdal.GetDriverByName(driver).Create(str(tmp_path/filename), 3, 2, 2, sample_type)
    ref = osr.SpatialReference(); ref.ImportFromEPSG(4326)
    ds.SetProjection(ref.ExportToWkt()); ds.SetGeoTransform((12,0.1,0,46,0,-0.1))
    expected = []
    for i in range(1,3):
        values = [0,1,2,3,4,10*i] if packing != "f" else [0.0,0.25,-0.5,3.125,4.5,10.75*i]
        expected.append(tuple(values))
        ds.GetRasterBand(i).WriteRaster(0,0,3,2,struct.pack("="+"6"+packing,*values))
    ds = None
    result = run(tmp_path,request(profile,filename))
    ds = gdal.Open(str(tmp_path/result["items"][0]["outputFiles"][0]["path"]))
    assert ds.RasterCount == 2
    for i in range(1,3):
        assert struct.unpack("=6"+packing,ds.GetRasterBand(i).ReadRaster()) == expected[i-1]

@pytest.mark.parametrize("change",["z","bigint","out_of_range","foreign","nested","mixed"])
def test_vector_unsupported_semantics_never_publish(tmp_path,change):
    vector(tmp_path)
    path = tmp_path/"input.geojson"
    data = json.loads(path.read_text())
    if change == "z": data["features"][0]["geometry"]["coordinates"].append(9)
    if change == "bigint": data["features"][0]["properties"]["number"] = 9007199254740993
    if change == "out_of_range": data["features"][0]["geometry"]["coordinates"][0] = 181
    if change == "foreign": data["features"][0]["other"] = "not representable"
    if change == "nested": data["features"][0]["properties"]["nested"] = {"a":2}
    if change == "mixed": data["features"][0]["properties"]["number"] = "text"
    path.write_text(json.dumps(data))
    with pytest.raises(backend.Refusal): run(tmp_path,request("vector_geojson_to_gpkg","input.geojson","points"))
    assert not (tmp_path/"output").exists()

@pytest.mark.parametrize("field",[None,"","Unicode 雪"])
def test_vector_null_empty_string_unicode_are_distinct(tmp_path,field):
    vector(tmp_path)
    path = tmp_path/"input.geojson"; data = json.loads(path.read_text())
    data["features"][0]["properties"]["label"] = field
    path.write_text(json.dumps(data))
    result = run(tmp_path,request("vector_geojson_to_gpkg","input.geojson","points"))
    ds = ogr.Open(str(tmp_path/result["items"][0]["outputFiles"][0]["path"]))
    assert ds.GetLayer(0).GetFeature(1).GetField("label") == field

@pytest.mark.parametrize("change",["type32","type64","bands","rotation","south_up","nodata_nan","metadata","scale","mask","spectral"])
def test_raster_loss_preflight_refuses_rich_or_invalid_state(tmp_path,change):
    if change in ("type32","type64","bands"):
        ds = gdal.GetDriverByName("GTiff").Create(str(tmp_path/"input.tif"),2,2,33 if change=="bands" else 1,gdal.GDT_Int32 if change=="type32" else gdal.GDT_Float64 if change=="type64" else gdal.GDT_Byte)
        ref=osr.SpatialReference();ref.ImportFromEPSG(4326)
        ds.SetProjection(ref.ExportToWkt());ds.SetGeoTransform((0,1,0,2,0,-1))
    else:
        raster(tmp_path);ds=gdal.Open(str(tmp_path/"input.tif"),gdal.GA_Update)
    if change=="rotation": ds.SetGeoTransform((0,1,0.2,2,0,-1))
    if change=="south_up": ds.SetGeoTransform((0,1,0,2,0,1))
    if change=="nodata_nan": ds.GetRasterBand(1).SetNoDataValue(float("nan"))
    if change=="metadata": ds.SetMetadataItem("USER","important")
    if change=="scale": ds.GetRasterBand(1).SetScale(0.1)
    if change=="mask": ds.GetRasterBand(1).CreateMaskBand(gdal.GMF_PER_DATASET)
    if change=="spectral": ds.SetMetadataItem("wavelength","{450}","ENVI")
    ds=None
    with pytest.raises(backend.Refusal): run(tmp_path,request("raster_gtiff_to_envi","input.tif"))
    assert not (tmp_path/"output").exists()


def test_nan_samples_preserved_with_finite_nodata(tmp_path):
    ds=gdal.GetDriverByName("GTiff").Create(str(tmp_path/"input.tif"),2,2,1,gdal.GDT_Float32)
    ref=osr.SpatialReference();ref.ImportFromEPSG(4326)
    ds.SetProjection(ref.ExportToWkt());ds.SetGeoTransform((0,1,0,2,0,-1))
    band=ds.GetRasterBand(1);band.SetNoDataValue(-9999);band.WriteRaster(0,0,2,2,struct.pack("=4f",0,float("nan"),1,-9999));ds=None
    result=run(tmp_path,request("raster_gtiff_to_envi","input.tif"))
    ds=gdal.Open(str(tmp_path/result["items"][0]["outputFiles"][0]["path"]))
    values=struct.unpack("=4f",ds.GetRasterBand(1).ReadRaster())
    import math
    assert values[0]==0 and math.isnan(values[1]) and values[2:]==(1,-9999)


def test_unknown_envi_sidecar_refused(tmp_path):
    raster(tmp_path,"ENVI","input.dat");(tmp_path/"input.unknown").write_text("keep")
    with pytest.raises(backend.Refusal): run(tmp_path,request("raster_envi_to_gtiff","input.dat"))
    assert (tmp_path/"input.unknown").read_text()=="keep"


def test_cancel_before_publish_cleans_only_private_staging(tmp_path,monkeypatch):
    vector(tmp_path)
    monkeypatch.setattr(backend,"publish",lambda *_:backend.refuse("CANCELLED","test cancellation"))
    with pytest.raises(backend.Refusal) as error: run(tmp_path,request("vector_geojson_to_gpkg","input.geojson","points"))
    # The syscall outcome is conservatively unknown once publication begins.
    assert error.value.code=="RECOVERY_REQUIRED"
    assert not (tmp_path/"output").exists() and not list(tmp_path.glob(".gis-convert-*"))


def test_exclusive_publish_rejects_competing_empty_directory(tmp_path,monkeypatch):
    vector(tmp_path);real=backend.publish
    def racing(*args):
        (tmp_path/"output").mkdir()
        real(*args)
    monkeypatch.setattr(backend,"publish",racing)
    with pytest.raises(backend.Refusal) as error: run(tmp_path,request("vector_geojson_to_gpkg","input.geojson","points"))
    assert error.value.code=="OUTPUT_EXISTS"
    assert (tmp_path/"output").is_dir() and not list((tmp_path/"output").iterdir())

@pytest.mark.parametrize("budget",["maxFeatures","maxCells","maxOutputBytes","maxBatchBytes"])
def test_distinct_resource_limits(tmp_path,budget):
    limits=dict(backend.DEFAULT_LIMITS);limits[budget]=1
    if budget=="maxCells":
        raster(tmp_path);args=request("raster_gtiff_to_envi","input.tif")
    else:
        vector(tmp_path);args=request("vector_geojson_to_gpkg","input.geojson","points")
    with pytest.raises(backend.Refusal) as error: backend.run_batch(args,str(tmp_path),"session","call",limits)
    assert error.value.code=="BUDGET_EXCEEDED"


def test_empty_layer_is_not_silently_assumed_lossless(tmp_path):
    data={"type":"FeatureCollection","name":"points","crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:OGC:1.3:CRS84"}},"features":[]}
    (tmp_path/"input.geojson").write_text(json.dumps(data))
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path,request("vector_geojson_to_gpkg","input.geojson","points"))
    assert error.value.code == "LOSS_NOT_ALLOWED"
    assert not (tmp_path/"output").exists()


def test_d1_osgeo_public_point_fixture_real_profile(tmp_path):
    import hashlib
    expected = "918a311c36ddadf7e6d0028df86c2cbb7402dd2d297d001b46cd063b9dd2b7ff"
    source = Path(__file__).parent / "data/public/featurecollection_point.json"
    assert hashlib.sha256(source.read_bytes()).hexdigest() == expected
    data = json.loads(source.read_text())
    assert data["type"] == "FeatureCollection" and "crs" not in data
    (tmp_path / "input.geojson").write_bytes(source.read_bytes())
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "public"))
    assert error.value.code == "CRS_REQUIRED"
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("mutation", ["null_crs", "string_fid", "big_fid", "missing_property", "properties_null", "duplicate_key"])
def test_raw_geojson_semantics_not_silently_coerced(tmp_path, mutation):
    vector(tmp_path)
    path = tmp_path / "input.geojson"
    data = json.loads(path.read_text())
    if mutation == "null_crs": data["crs"] = None
    elif mutation == "string_fid": data["features"][0]["id"] = "external-id"
    elif mutation == "big_fid": data["features"][0]["id"] = 9007199254740992
    elif mutation == "missing_property": del data["features"][0]["properties"]["label"]
    elif mutation == "properties_null": data["features"][0]["properties"] = None
    text = json.dumps(data)
    if mutation == "duplicate_key": text = text.replace('"FeatureCollection"', '"FeatureCollection", "type": "FeatureCollection"', 1)
    path.write_text(text)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points"))
    assert error.value.code == "LOSS_NOT_ALLOWED"
    assert not (tmp_path / "output").exists()


def test_d1_osgeo_byte_real_raster_profiles(tmp_path):
    source = Path(__file__).parent / "data/public/byte.tif"
    assert hashlib.sha256(source.read_bytes()).hexdigest() == "59ed6e9dd19291bbdc230092ab7f6bc46fb0537ee4c9eec15dd58021cd9c12be"
    (tmp_path / "input.tif").write_bytes(source.read_bytes())
    first = run(tmp_path, request("raster_gtiff_to_envi", "input.tif", output="envi"))
    second = run(tmp_path, request("raster_envi_to_gtiff", "envi/converted.dat", output="gtiff"))
    a = first["items"][0]["sourceMetadata"]
    b = second["items"][0]["outputMetadata"]
    assert a["width"] == b["width"] == 20 and a["height"] == b["height"] == 20
    assert a["bands"] == b["bands"] and a["transform"] == b["transform"]
    assert backend.srs_equal(a["crs"], b["crs"])
    ds = gdal.Open(str(tmp_path / "gtiff/converted.tif"))
    original = gdal.Open(str(source))
    assert ds.ReadRaster() == original.ReadRaster()


def test_gpkg_prefixed_business_table_is_not_a_spatial_index(tmp_path):
    import sqlite3
    vector(tmp_path, "GPKG", "input.gpkg")
    with sqlite3.connect(tmp_path / "input.gpkg") as db:
        db.execute("CREATE TABLE rtree_points_geom_private(note TEXT)")
        db.execute("INSERT INTO rtree_points_geom_private VALUES ('must not disappear')")
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_gpkg_to_geojson", "input.gpkg", "points"))
    assert error.value.code == "LOSS_NOT_ALLOWED"
    assert not (tmp_path / "output").exists()


def test_envi_custom_dataset_description_is_refused(tmp_path):
    raster(tmp_path, "ENVI", "input.dat")
    import re
    header = tmp_path / "input.hdr"
    text = header.read_text()
    text = re.sub(r"description\s*=\s*\{.*?\}", "description = {Calibration acquisition: instrument serial 1234; processing level L1}", text, flags=re.S)
    header.write_text(text)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("raster_envi_to_gtiff", "input.dat"))
    assert error.value.code == "LOSS_NOT_ALLOWED"
    assert not (tmp_path / "output").exists()


def test_color_interpretation_normalization_is_explicit(tmp_path):
    raster(tmp_path, "ENVI", "input.dat")
    result = run(tmp_path, request("raster_envi_to_gtiff", "input.dat"))
    item = result["items"][0]
    assert item["sourceMetadata"]["bands"][0]["colorInterpretation"] == "Undefined"
    assert item["outputMetadata"]["bands"][0]["colorInterpretation"] == "Gray"
    assert "grayscale_interpretation_normalization" in item["changesAllowed"]
    assert "color_interpretation" in item["qc"]["checks"]


def test_output_parent_swap_is_recovery_required_without_external_writes(tmp_path, monkeypatch):
    vector(tmp_path)
    (tmp_path / "parent").mkdir(); (tmp_path / "decoy").mkdir()
    real = backend.publish
    def swap(*args):
        (tmp_path / "parent").rename(tmp_path / "moved-parent")
        (tmp_path / "parent").symlink_to(tmp_path / "decoy", target_is_directory=True)
        real(*args)
    monkeypatch.setattr(backend, "publish", swap)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points", output="parent/result"))
    assert error.value.code == "RECOVERY_REQUIRED"
    assert not list((tmp_path / "decoy").iterdir())
    assert (tmp_path / "moved-parent/result/receipt.json").is_file()


def test_source_change_inside_publish_is_recovery_required(tmp_path, monkeypatch):
    vector(tmp_path); real = backend.publish
    def change(*args):
        source = tmp_path / "input.geojson"
        source.write_text(source.read_text().replace("地点0", "changed"))
        real(*args)
    monkeypatch.setattr(backend, "publish", change)
    with pytest.raises(backend.Refusal) as error:
        run(tmp_path, request("vector_geojson_to_gpkg", "input.geojson", "points"))
    assert error.value.code == "RECOVERY_REQUIRED"
    assert (tmp_path / "output/receipt.json").is_file()


def test_envi_sibling_discovery_is_enabled_for_snapshot(tmp_path, monkeypatch):
    """A hostile inherited option cannot disable the required ENVI header discovery."""
    backend.gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
    try:
        (tmp_path / "input.tif").write_bytes((Path(__file__).parent / "data/public/byte.tif").read_bytes())
        result = backend.run_batch(request("raster_gtiff_to_envi", "input.tif"), str(tmp_path), "s", "c")
        assert result["success"] is True
    finally:
        backend.gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", None)


def spectral(root):
    raster(root, "ENVI", "input.dat")
    header = root / "input.hdr"
    text = header.read_text()
    text = text[:text.index("band names")] if "band names" in text else text
    header.write_text(text + """band names = {Blue}
wavelength units = Micrometers
wavelength = {0.475}
fwhm = {-1}
bbl = {1}
reflectance scale factor = 10000
""")
    return request("raster_envi_remote_to_gtiff", "input.dat")


def test_remote_companion_raw_dn_and_exact_budgets(tmp_path):
    args = spectral(tmp_path)
    item = run(tmp_path, args)["items"][0]
    manifest = json.loads((tmp_path / "output/converted.envi.json").read_text())
    assert manifest["headerSha256"] == item["inputFiles"][1]["sha256"]
    assert manifest["reflectanceScaleFactor"] == 10000
    assert manifest["bandNames"] == ["Blue"]
    assert manifest["bbl"] == [1] and manifest["fwhm"] == [-1]
    assert manifest["wavelength"] == [0.475]
    assert [file["role"] for file in item["outputFiles"]] == ["main", "metadata"]
    with gdal.Open(str(tmp_path / "output/converted.tif")) as ds:
        band = ds.GetRasterBand(1)
        assert band.GetScale() in (None, 1) and band.GetOffset() in (None, 0)
        assert band.ReadRaster() == (tmp_path / "input.dat").read_bytes()
    assert gdal.GetCacheMax() == 32 * 1024 * 1024
    assert gdal.GetConfigOption("GDAL_NUM_THREADS") == "1"
    total = sum(f["sizeBytes"] for f in item["inputFiles"] + item["outputFiles"])
    for key in ("maxOutputBytes", "maxBatchBytes"):
        args["outputDir"] = key
        limits = dict(backend.DEFAULT_LIMITS, maxCells=20)
        limits[key] = total - 1
        with pytest.raises(backend.Refusal, match="budget exceeded"):
            backend.run_batch(args, tmp_path, "s", "c", limits)
        assert not (tmp_path / key).exists()
        limits[key] = total
        assert backend.run_batch(args, tmp_path, "s", "c", limits)["success"]


@pytest.mark.parametrize("bad", ["bbl = {2}", "wavelength = {1,2}", "fwhm = {NaN}",
                                  "reflectance scale factor = 0", "custom = {untracked}", "sidecar"])
def test_remote_rejects_untracked_or_invalid_spectral_state(tmp_path, bad):
    args = spectral(tmp_path)
    if bad == "sidecar":
        (tmp_path / "input.dat.aux.xml").write_text("<PAMDataset/>")
    else:
        header = tmp_path / "input.hdr"
        key = bad.split(" = ")[0]
        lines = [line for line in header.read_text().splitlines() if not line.startswith(key + " = ")]
        header.write_text("\n".join(lines + [bad, ""]))
    with pytest.raises(backend.Refusal):
        run(tmp_path, args)
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("key,cap", [("maxCells", 64_000_000), ("maxFileBytes", 256 * 1024**2)])
def test_import_hard_caps(tmp_path, key, cap):
    args = spectral(tmp_path)
    assert backend.DEFAULT_LIMITS[key] == cap
    limits = dict(backend.DEFAULT_LIMITS)
    limits[key] = cap + 1
    with pytest.raises(backend.Refusal, match="design caps"):
        backend.run_batch(args, tmp_path, "s", "c", limits)


def projected_shape(root):
    with ogr.GetDriverByName("ESRI Shapefile").CreateDataSource(str(root / "lake.shp")) as ds:
        layer = ds.CreateLayer("lake", osr.SpatialReference("EPSG:32651"), ogr.wkbPoint, options=["ENCODING=UTF-8"])
        layer.CreateField(ogr.FieldDefn("label", ogr.OFTString))
        feature = ogr.Feature(layer.GetLayerDefn())
        feature.SetGeometry(ogr.CreateGeometryFromWkt("POINT (321000 3410000)"))
        feature.SetField(0, "太湖")
        layer.CreateFeature(feature)
    return request("vector_shp_to_gpkg", "lake.shp", "lake")


def test_projected_shape_with_utf8_cpg(tmp_path):
    item = run(tmp_path, projected_shape(tmp_path))["items"][0]
    assert [f["role"] for f in item["inputFiles"]] == ["main", "index", "attributes", "projection", "encoding"]
    assert item["sourceMetadata"]["featuresHash"] == item["outputMetadata"]["featuresHash"]
    with ogr.Open(str(tmp_path / "output/converted.gpkg")) as ds:
        layer = ds.GetLayer(0)
        assert layer.GetSpatialRef().GetAuthorityCode(None) == "32651"
        assert layer.GetFeature(0).GetField("label") == "太湖"


@pytest.mark.parametrize("damage", ["shp", "shx", "dbf", "prj", "cpg", "extra", "index", "unmarked_utf8",
                                    "missing-shp", "missing-shx", "missing-prj", "missing-dbf"])
def test_invalid_shape_group_never_publishes(tmp_path, damage):
    args = projected_shape(tmp_path)
    if damage.startswith("missing-"):
        (tmp_path / ("lake." + damage[8:])).unlink()
    elif damage == "extra":
        (tmp_path / "lake.qix").write_bytes(b"unexpected")
    elif damage == "index":
        index = tmp_path / "lake.shx"
        index.write_bytes(index.read_bytes()[:100] + struct.pack(">II", 49, 10))
    elif damage == "unmarked_utf8":
        (tmp_path / "lake.cpg").unlink()
    else:
        (tmp_path / ("lake." + damage)).write_bytes(b"bad")
    with pytest.raises(backend.Refusal):
        run(tmp_path, args)
    assert not (tmp_path / "output").exists()
    assert not list(tmp_path.glob(".gis-convert-*"))
