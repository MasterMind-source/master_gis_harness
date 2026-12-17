"""Independent GeoTIFF fixtures and cell-by-cell checks for the packed tool."""

import hashlib
import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
GRID = (500000, 10, 0, 4500000, 0, -10)
CRS = osr.SpatialReference()
CRS.ImportFromEPSG(32632)
NODATA = -9999


def create(name, width=7, height=7, bands=1, crs=CRS, grid=GRID):
    z = np.full((height, width), 10, dtype=np.float32)
    if name == "basin":
        # Only a diagonal joins the second pool. Equal-level banks isolate the last pit.
        z[1, 1:3] = [4, 8]
        z[2, 3] = 9.5
        z[3, 3] = 7
        z[3, 4] = NODATA
        z[3, 5] = 1
    elif name == "empty":
        z.fill(NODATA)
    else:
        z.fill(6)
    with gdal.GetDriverByName("GTiff").Create(
        f"{name}.tif", width, height, bands, gdal.GDT_Float32
    ) as ds:
        ds.SetGeoTransform(grid)
        if crs:
            ds.SetSpatialRef(crs)
        for i in range(bands):
            band = ds.GetRasterBand(i + 1)
            band.SetUnitType("m")
            band.SetNoDataValue(NODATA)
            band.WriteArray(z)


def fixtures():
    for name, width, height in [
        ("basin", 7, 7),
        ("limit", 256, 256),
        ("over", 257, 256),
        ("min", 3, 3),
        ("narrow", 2, 3),
        ("short", 3, 2),
    ]:
        create(name, width, height)
    create("multi", bands=2)
    create("unreferenced", crs=None)
    create("oblong", grid=(*GRID[:-1], -20))
    create("empty")
    Path("broken.tif").write_text("not a raster")
    Path("link.tif").symlink_to("../outside.tif")
    Path("../outside.tif").write_bytes(Path("basin.tif").read_bytes())
    print(gdal.VersionInfo("RELEASE_NAME"))


def verify(receipt):
    for item in [receipt["source"], *receipt["outputs"].values()]:
        data = Path(item["path"]).read_bytes()
        assert len(data) == item["sizeBytes"]
        assert hashlib.sha256(data).hexdigest() == item["sha256"]

    def output(role):
        return Path(receipt["outputs"][role]["path"])

    manifest = json.loads(output("manifest").read_text())
    assert json.loads(output("qc").read_text()) == receipt["qc"] == manifest["qc"]
    assert manifest["scenario"] == receipt["scenario"]
    assert manifest["source"] == receipt["source"]
    name = Path(receipt["source"]["path"]).stem
    size = {"basin": 7, "min": 3, "limit": 256}[name]
    assert manifest["grid"] == {
        "width": size,
        "height": size,
        "crs": "EPSG:32632",
        "geotransform": list(GRID),
        "pixelAreaM2": 100,
    }
    depth = np.full((size, size), 4, dtype=np.float32)
    mask = np.ones_like(depth, dtype=np.uint8)
    if name == "basin":
        depth.fill(NODATA)
        depth[1, 1:3] = [6, 2]
        depth[2:4, 3] = [0.5, 3]
        mask[:] = depth > 0
        mask[3, 4] = 255

    for role, expected, nd in [
        ("wetMask", mask, 255),
        ("relativeDepth", depth, NODATA),
    ]:
        with gdal.Open(str(output(role))) as ds:
            assert ds.GetDriver().ShortName == "GTiff"
            assert (ds.RasterCount, ds.RasterXSize, ds.RasterYSize) == (1, size, size)
            assert ds.GetGeoTransform() == GRID and ds.GetSpatialRef().IsSame(CRS)
            band = ds.GetRasterBand(1)
            assert band.GetNoDataValue() == nd
            pixels = band.ReadAsArray()
            assert pixels.dtype == expected.dtype
            np.testing.assert_array_equal(pixels, expected)
            np.testing.assert_array_equal(
                band.GetMaskBand().ReadAsArray() != 0, expected != nd
            )
    count = int((mask == 1).sum())
    assert (
        manifest["summary"]
        == receipt["summary"]
        == {
            "validCellCount": int((mask != 255).sum()),
            "wettedCellCount": count,
            "wettedAreaM2": 100 * count,
            "maxDepth": float(depth.max()),
            "depthUnit": "m",
        }
    )
    print(json.dumps({"dem": name, "size": size, "summary": receipt["summary"]}))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("GDAL checks require enabled assertions")
    if sys.argv[1] == "create":
        fixtures()
    else:
        verify(json.load(sys.stdin))
