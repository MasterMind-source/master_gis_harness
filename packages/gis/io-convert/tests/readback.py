"""Compare native outputs directly to the immutable QuickBird, HJ-1B and Taihu fixtures."""
import argparse
import hashlib
import json
from pathlib import Path

from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()
gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")
gdal.SetConfigOption("PROJ_NETWORK", "OFF")
gdal.SetCacheMax(32 * 1024**2)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def raster(source, target):
    hj = source.name.startswith("hj1b")
    shape = (2711, 2894, 4) if hj else (1500, 1500, 4)
    with gdal.Open(str(source)) as left, gdal.Open(str(target)) as right:
        assert right.GetDriver().ShortName == "GTiff"
        for ds in (left, right):
            assert (ds.RasterXSize, ds.RasterYSize, ds.RasterCount) == shape
        assert left.GetSpatialRef().IsSame(right.GetSpatialRef())
        transform = left.GetGeoTransform()
        assert transform == right.GetGeoTransform()
        for i in range(1, 5):
            a, b = left.GetRasterBand(i), right.GetRasterBand(i)
            assert a.DataType == b.DataType and a.GetNoDataValue() == b.GetNoDataValue()
            assert b.GetScale() in (None, 1) and b.GetOffset() in (None, 0)
            assert a.GetMaskFlags() == b.GetMaskFlags()
            for row in range(0, shape[1], 64):
                window = (0, row, shape[0], min(64, shape[1] - row))
                assert a.ReadRaster(*window) == b.ReadRaster(*window)
                assert a.GetMaskBand().ReadRaster(*window) == b.GetMaskBand().ReadRaster(*window)
    manifest = json.loads(target.with_suffix(".envi.json").read_text())
    header = source.with_suffix(".hdr")
    assert manifest["schemaVersion"] == "envi-metadata/1" and manifest["sampleEncoding"] == "raw_dn"
    assert manifest["headerSha256"] == sha(header)
    assert manifest["reflectanceScaleFactor"] == (10000 if hj else None)
    assert manifest["wavelength"] == ([0.475, 0.560, 0.660, 0.830] if hj else [0.485, 0.560, 0.660, 0.830])
    assert manifest["fwhm"] == ([-1] * 4 if hj else [0.065, 0.1, 0.065, 0.11])
    assert manifest["bbl"] == ([1] * 4 if hj else None)
    text = header.read_text()
    assert manifest["description"] and manifest["description"] in text
    assert len(manifest["bandNames"]) == 4 and all(name in text for name in manifest["bandNames"])
    companion = {"band names", "wavelength", "fwhm", "description", "wavelength units"}
    if hj:
        companion.update(["bbl", "reflectance scale factor"])
    assert companion <= set(manifest["fieldsOutsideGeoTiff"])
    return dict(shape=shape, samples=shape[0]*shape[1]*shape[2], transform=transform, crsEqual=True,
                rawDnEqual=True, masksEqual=True, defaultScaleOffset=True, metadata="PASS")


def vector(source, target):
    with ogr.Open(str(source)) as left, ogr.Open(str(target)) as right:
        assert right.GetDriver().GetName() == "GPKG"
        a, b = left.GetLayer(0), right.GetLayer(0)
        assert a.GetFeatureCount() == b.GetFeatureCount() == 1
        assert a.GetName() == b.GetName() == "taihu_vector"
        assert a.GetSpatialRef().IsProjected() and a.GetSpatialRef().IsSame(b.GetSpatialRef())
        assert b.GetSpatialRef().GetLinearUnits() == 1
        schema = [(f.GetName(), f.GetTypeName()) for f in a.schema]
        assert len(schema) == 47 and schema == [(f.GetName(), f.GetTypeName()) for f in b.schema]
        assert all(field.isascii() and kind == "Real" for field, kind in schema)
        assert not a.GetMetadata("SHAPEFILE").get("SOURCE_ENCODING")
        x, y = a.GetNextFeature(), b.GetNextFeature()
        assert x.GetFID() == y.GetFID() and x.items() == y.items()
        g, h = x.geometry(), y.geometry()
        assert g.ExportToWkb() == h.ExportToWkb() and h.IsValid()
        assert h.GetGeometryName() == "MULTIPOLYGON" and h.GetGeometryCount() == 3
        holes = [p.GetGeometryCount() - 1 for p in h]
        assert holes == [0, 0, 43]
        vertices = sum(r.GetPointCount() for p in h for r in p)
        assert vertices == 13322
        assert h.GetArea() == g.GetArea() and round(h.GetArea()/1e6, 2) == 2304.43
        return dict(fields=schema, encoding="ASCII names and numeric DBF values, no CPG or LDID",
                    crsEqual=True, geometryWkbEqual=True, parts=3, holesByPart=holes,
                    vertices=vertices, planarAreaKm2=h.GetArea()/1e6)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("raw", type=Path)
    parser.add_argument("outputs", type=Path)
    args = parser.parse_args()
    inputs = {}
    for record in json.loads((args.raw / "MANIFEST_SHA256.json").read_text())["files"]:
        path = args.raw / record["relative_path"]
        assert sha(path) == record["sha256"]
        inputs[path.name] = path
    receipt = json.loads((args.outputs / "receipt.json").read_text())
    report = {}
    for item in receipt["items"]:
        for group, files in (("inputFiles", inputs), ("outputFiles", {p.name: p for p in args.outputs.iterdir()})):
            for file in item[group]:
                path = files[Path(file["path"]).name]
                assert sha(path) == file["sha256"] and path.stat().st_size == file["sizeBytes"]
        source = inputs[item["inputFiles"][0]["path"]]
        target = args.outputs / Path(item["outputFiles"][0]["path"]).name
        report[source.name] = (vector if source.suffix == ".shp" else raster)(source, target)
    assert set(report) == {"aug_25_2007.dat", "oct_07_2002.dat", "hj1b_ccd1_20091006_reflectance.dat", "taihu_vector.shp"}
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
