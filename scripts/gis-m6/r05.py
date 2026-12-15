"""Prepare fixed R05 controls and calculate numerical metrics from output files."""
import csv
import json
import math
import sys
from pathlib import Path

import numpy as np
from osgeo import gdal

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fixtures import raster


def grid(path):
    with gdal.Open(str(path)) as dataset:
        return dataset.ReadAsArray()


def errors(delta):
    assert delta.size and np.isfinite(delta).all()
    return dict(samples=int(delta.size), mae=float(np.abs(delta).mean()),
                rmse=float(np.sqrt(np.square(delta).mean())), bias=float(delta.mean()))


def prepare(workspace, sentinel, dem):
    assets = workspace / "assets"
    red = sentinel / "B04.tif"
    nir = sentinel / "B08.tif"
    with gdal.Open(str(red)) as ds:
        transform = ds.GetGeoTransform()
        width, height = ds.RasterXSize, ds.RasterYSize
        x, dx, _, y, _, dy = transform
        projection = ds.GetProjection()
        gdal.Translate(str(assets / "reference.tif"), ds)
        shifted = gdal.Translate("", ds, format="MEM")
        shifted.SetGeoTransform((x + 3 * dx, dx, 0, y - 2 * dy, 0, dy))
        gdal.Warp(str(assets / "target.tif"), shifted, format="GTiff", dstSRS=projection,
                  outputBounds=(x, y + height * dy, x + width * dx, y), width=width, height=height,
                  resampleAlg="near", dstNodata=0)
    decoded = []
    for source in [red, nir]:
        with gdal.Open(str(source)) as ds:
            dn = ds.ReadAsArray()
            # GDAL unscale reads the STAC calibration copied onto the band.
            memory = gdal.Translate("", ds, format="MEM")
            band = memory.GetRasterBand(1)
            band.SetScale(0.0001)
            band.SetOffset(-0.1)
            physical = gdal.Translate("", memory, format="MEM", unscale=True, outputType=gdal.GDT_Float32)
            decoded.append(np.where(dn == 0, np.nan, physical.ReadAsArray()))
    raster(assets / "reflectance.tif", np.stack(decoded, axis=2), gdal.GDT_Float32,
           transform, nodata=float("nan"), unit="1", descriptions=("red", "nir"))
    gdal.Translate(str(workspace / "raleigh-nw.tif"), str(dem), srcWin=[0, 0, 48, 48])
    landsat = np.arange(1024, dtype=np.uint16).reshape(32, 32) * 40
    raster(assets / "LC08_L2SP_016035_20240101_20240109_02_T1_SR_B4.TIF",
           landsat, gdal.GDT_UInt16, nodata=0)
    slope = np.tile(200 - np.arange(32, dtype=np.float32), (24, 1))
    raster(workspace / "plane.tif", slope, gdal.GDT_Float32)
    with (workspace / "points.csv").open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["X", "Y", "Z", "Intensity", "ReturnNumber", "NumberOfReturns", "Classification"])
        for row, col in np.ndindex(64, 64):
            z = 100 + 0.025 * col + 0.015 * row
            writer.writerow([col, row, round(z, 3), 1, 1, 1, 2])
            if 23 <= col <= 40 and 23 <= row <= 40:
                writer.writerow([col, row, round(z + 5, 3), 2, 1, 1, 6])


def spectral(workspace, sentinel, output):
    dn = [grid(sentinel / f"{band}.tif").astype(np.float64) for band in ("B04", "B08")]
    reference = [band / 10000 - 0.1 for band in dn]
    actual = grid(workspace / "assets/reflectance.tif").astype(np.float64)
    np.testing.assert_array_equal(np.isfinite(actual), np.asarray(dn) != 0)
    reflectance = [errors((actual[i] - reference[i])[dn[i] != 0]) for i in range(2)]
    denominator = reference[0] + reference[1]
    valid = (dn[0] != 0) & (dn[1] != 0) & (np.abs(denominator) > 1e-6)
    ndvi = grid(workspace / output)
    np.testing.assert_array_equal(np.isfinite(ndvi), valid)
    stable = valid & (np.abs(denominator) >= 0.02)
    expected = (reference[1][valid] - reference[0][valid]) / denominator[valid]
    residual = ndvi[valid] - expected
    return dict(red=reflectance[0], nir=reflectance[1], ndvi=errors(residual[stable[valid]]),
                allFiniteNdvi=errors(residual), excludedLowDenominator=int((valid & ~stable).sum()))


def landsat(workspace, path):
    dn = np.arange(1024, dtype=np.float64).reshape(32, 32) * 40
    actual = grid(workspace / path)
    np.testing.assert_array_equal(np.isfinite(actual), dn != 0)
    return errors(actual[dn != 0] - (dn[dn != 0] * 0.0000275 - 0.2))


def hydro(workspace, flow, name):
    direction_path = workspace / flow / "direction.tif"
    direction = grid(direction_path)
    actual = grid(workspace / flow / "accumulation.tif").astype(np.int64)
    valid = direction != 255
    terminal = direction == 0
    rows, cols = direction.shape
    expected = np.zeros_like(actual)
    d8 = {64: (-1, 0), 128: (-1, 1), 1: (0, 1), 2: (1, 1),
          4: (1, 0), 8: (1, -1), 16: (0, -1), 32: (-1, -1)}
    for r, c in zip(*np.where(valid), strict=True):
        seen = set()
        while True:
            assert 0 <= r < rows and 0 <= c < cols and valid[r, c] and (r, c) not in seen
            seen.add((r, c))
            expected[r, c] += 1
            if terminal[r, c]:
                break
            dr, dc = d8[int(direction[r, c])]
            r, c = r + dr, c + dc
    if name == "plane":
        expected = np.tile(np.arange(1, cols + 1), (rows, 1))
    r, c = map(int, np.unravel_index(np.argmax(np.where(terminal, expected, 0)), direction.shape))
    with gdal.Open(str(direction_path)) as ds:
        x, dx, _, y, _, dy = ds.GetGeoTransform()
        epsg = ds.GetSpatialRef().GetAuthorityCode(None)
    return dict(validCells=int(valid.sum()), terminalCells=int(terminal.sum()),
                terminalMassErrorCells=abs(int(actual[terminal].sum()) - int(valid.sum())),
                accumulationRmseCells=errors(actual[valid] - expected[valid])["rmse"],
                expectedBasinCells=int(expected[r, c]),
                center=dict(x=x + (c + 0.5) * dx, y=y + (r + 0.5) * dy, crs=f"EPSG:{epsg}"))


def pointcloud(csv_path):
    with Path(csv_path).open(newline="") as file:
        values = list(csv.DictReader(file))
    assert len(values) == 4420
    truth = np.array([float(row["Intensity"]) == 1 for row in values])
    ground = np.array([float(row["Classification"]) == 2 for row in values])
    terrain = np.array([100 + 0.025 * float(row["X"]) + 0.015 * float(row["Y"]) for row in values])
    height = np.array([float(row["Z"]) for row in values])
    false_neg = int((truth & ~ground).sum())
    false_pos = int((~truth & ground).sum())
    agreement = float((truth == ground).mean())
    chance = float(truth.mean() * ground.mean() + (~truth).mean() * (~ground).mean())
    return dict(points=len(values), trueGround=int(truth.sum()), falseGround=false_pos,
                missedGround=false_neg, typeI=false_neg / int(truth.sum()),
                typeII=false_pos / int((~truth).sum()), totalError=1 - agreement,
                kappa=(agreement - chance) / (1 - chance),
                groundElevationRmseM=errors(height[ground] - terrain[ground])["rmse"])


def rinex3(workspace, runtime):
    # Fixed ECEF delta (3,4,12) and three GPST epochs, encoded as RINEX 3.04.
    import datetime as dt
    sys.path.insert(0, str(runtime))
    import georinex as gr

    def line(value, label):
        return f"{value:<60}{label:<20}\n"

    def create(name, xyz):
        path = workspace / "assets" / f"{name}.obs"
        header = line("     3.04           OBSERVATION DATA    G", "RINEX VERSION / TYPE")
        header += line("STEP13              GIS HARNESS         20240101 000000 UTC", "PGM / RUN BY / DATE")
        header += line(name.upper(), "MARKER NAME")
        header += line("".join(f"{part:14.4f}" for part in xyz), "APPROX POSITION XYZ")
        header += line("G    2 C1C L1C", "SYS / # / OBS TYPES")
        header += line("  2024     1     1     0     0    0.0000000     GPS", "TIME OF FIRST OBS")
        header += line("", "END OF HEADER")
        epochs = "".join(
            f"> 2024 01 01 00 {minute:02d} {second:10.7f}  0  1\nG01{20200000:14.3f}  {106151716:14.3f}  \n"
            for minute, second in [(0, 0), (0, 30), (1, 0)]
        )
        path.write_text(header + epochs, encoding="ascii")
        return path

    base = create("base", (6378137, 0, 0))
    rover = create("rover", (6378140, 4, 12))
    displacement = np.array(gr.rinexheader(rover)["position"]) - gr.rinexheader(base)["position"]
    expected_times = [dt.datetime(2024, 1, 1) + dt.timedelta(seconds=i) for i in (0, 30, 60)]
    observed_times = gr.gettime(rover)
    assert len(observed_times) == len(expected_times)
    return dict(deltaEcefM=displacement.tolist(), lengthM=float(np.linalg.norm(displacement)),
                coordinateErrorM=float(np.linalg.norm(displacement - [3, 4, 12])),
                lengthErrorM=abs(float(np.linalg.norm(displacement)) - 13),
                epochRmseSeconds=math.sqrt(sum((actual - expected).total_seconds() ** 2
                    for actual, expected in zip(observed_times, expected_times, strict=True)) / len(expected_times)))


if __name__ == "__main__":
    action, *arguments = sys.argv[1:]
    functions = dict(prepare=prepare, spectral=spectral, landsat=landsat, hydro=hydro, pointcloud=pointcloud, rinex3=rinex3)
    paths = [Path(arg) for arg in arguments]
    result = functions[action](*paths) if action != "hydro" else hydro(paths[0], *arguments[1:])
    print(json.dumps(result, allow_nan=False))
