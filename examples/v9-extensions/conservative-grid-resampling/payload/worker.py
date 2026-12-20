"""Conserve the integral of an intensive field over valid overlapping cell areas."""
from functools import lru_cache
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image
from pyproj import CRS, Transformer
from shapely import Polygon, STRtree
import shapely


MAX_CELLS = 10_000


def grid(bounds, shape, epsg):
    """Return a validated north-up, pixel-area grid in the selected horizontal CRS."""
    west, south, east, north = map(float, bounds)
    rows, cols = shape
    crs = CRS.from_epsg(epsg)
    if not (crs.is_geographic or crs.is_projected):
        raise ValueError("A horizontal geographic or projected EPSG CRS is required")
    if not (all(map(math.isfinite, (west, south, east, north))) and west < east and south < north):
        raise ValueError("Expected finite ordered bounds [west, south, east, north]")
    if type(rows) is not int or type(cols) is not int or not (0 < rows and 0 < cols and rows * cols <= MAX_CELLS):
        raise ValueError("Expected a positive [rows, columns] grid within the example cell limit")
    return np.linspace(west, east, cols + 1), np.linspace(north, south, rows + 1), crs


def geotiff(path):
    """Read a single-band, north-up GeoTIFF with embedded EPSG and no sidecar dependencies."""
    with Image.open(path, formats=["TIFF"]) as image:
        cols, rows = image.size
        if rows * cols > MAX_CELLS or image.getbands() not in (("I",), ("F",), ("L",)):
            raise ValueError("Expected a bounded single-band numeric GeoTIFF")
        tags = image.tag_v2
        keys = tags[34735]
        entries = zip(keys[4::4], keys[5::4], keys[6::4], keys[7::4])
        codes = {key: value for key, location, count, value in entries if location == 0 and count == 1}
        if codes.get(1025, 1) != 1 or tags.get(274, 1) != 1 or 34264 in tags:
            raise ValueError("Expected an unrotated north-up PixelIsArea GeoTIFF")
        dx, dy, _ = tags[33550]
        i, j, _, x, y, _ = tags[33922]
        west, north = x - i * dx, y + j * dy
        spec = grid([west, north - rows * dy, west + cols * dx, north], [rows, cols], codes.get(3072, codes.get(2048)))
        if tags.get(258) == (64,):
            raise ValueError("Use the JSON grid payload for 64-bit raster samples")
        data = np.asarray(image)
        if tags.get(258) == (32,) and tags.get(339, (1,)) == (1,) and data.dtype == np.int32:
            data = data.view(np.uint32)
        nodata = float(tags[42113].strip("\0")) if 42113 in tags else None
        return spec, data.astype(float), nodata


def source_grid(inputs):
    """Load the sole staged grid with null or sentinel samples interpreted as NoData."""
    if set(inputs) == {"source.tif"}:
        return geotiff(inputs["source.tif"])
    if set(inputs) != {"grid.json"}:
        raise ValueError("Supply either grid.json or source.tif")
    data = json.loads(Path(inputs["grid.json"]).read_text(encoding="utf-8"))
    values = np.asarray(data["values"], dtype=float)
    if values.ndim != 2:
        raise ValueError("Expected a 2D array of grid values")
    return grid(data["bounds"], values.shape, data["epsg"]), values, data["nodata"]


def target_grid(params):
    """Resolve bounds and exactly one size selector to a regular grid."""
    bounds = params["target_bounds"]
    if ("target_shape" in params) == ("target_resolution" in params):
        raise ValueError("Select exactly one of target_shape or target_resolution")
    if "target_shape" in params:
        shape = params["target_shape"]
    else:
        dx, dy = params["target_resolution"]
        if not (dx > 0 and dy > 0):
            raise ValueError("Resolution must be positive")
        sizes = [(bounds[3] - bounds[1]) / dy, (bounds[2] - bounds[0]) / dx]
        shape = [round(size) for size in sizes]
        if not all(math.isclose(size, n, rel_tol=1e-10, abs_tol=1e-10) for size, n in zip(sizes, shape)):
            raise ValueError("Target resolution must tile the bounds")
    return grid(bounds, shape, params["target_epsg"])


def equal_area(source):
    """Center an ellipsoidal equal-area chart on the source footprint."""
    xs, ys, crs = source
    to_wgs = Transformer.from_crs(crs, 4326, always_xy=True)
    lon, lat = to_wgs.transform((xs[0] + xs[-1]) / 2, (ys[0] + ys[-1]) / 2, errcheck=True)
    return CRS.from_proj4(f"+proj=laea +lon_0={lon} +lat_0={lat} +datum=WGS84 +units=m +type=crs")


def footprints(spec, area_crs):
    """Densify shared edges in square-metre coordinates and return cells and their outer footprint."""
    xs, ys, crs = spec
    project = Transformer.from_crs(crs, area_crs, always_xy=True)

    @lru_cache(maxsize=None)
    def edge(a, b):
        start, stop = np.array(a), np.array(b)
        tolerance = None
        for segments in (4, 16, 64, 256, 1024, 4096):
            samples = np.linspace(start, stop, 2 * segments + 1).T
            points = np.column_stack(project.transform(*samples, errcheck=True))
            if tolerance is None:
                tolerance = max(1e-6, 1e-8 * np.linalg.norm(points[-1] - points[0]))
            if np.all(np.linalg.norm(points[1::2] - (points[:-2:2] + points[2::2]) / 2, axis=1) <= tolerance):
                return points
        raise ValueError("Grid edge has excessive curvature or crosses a projection discontinuity")

    def segment(a, b):
        return (edge(a, b) if a < b else edge(b, a)[::-1])[:-1]

    def polygon(vertices):
        ring = np.concatenate([segment(a, b) for a, b in zip(vertices, vertices[1:] + vertices[:1])])
        result = Polygon(ring)
        if not result.is_valid or result.area <= 0:
            raise ValueError("Projected grid has an invalid footprint")
        return result

    outer = ([(x, ys[0]) for x in xs[:-1]] + [(xs[-1], y) for y in ys[:-1]]
             + [(x, ys[-1]) for x in xs[:0:-1]] + [(xs[0], y) for y in ys[:0:-1]])
    cells = [polygon([(l, t), (r, t), (r, b), (l, b)]) for t, b in zip(ys, ys[1:]) for l, r in zip(xs, xs[1:])]
    return np.asarray(cells, dtype=object), polygon(outer)


def resample(source, values, nodata, target):
    """Allocate valid source mass by physical overlap area, retaining the denominator of each target mean."""
    area_crs = equal_area(source)
    data = values.ravel()
    valid = np.isfinite(data)
    if nodata is not None:
        valid &= data != nodata
    source_cells, _ = footprints(source, area_crs)
    source_cells, data = source_cells[valid], data[valid]
    target_cells, outline = footprints(target, area_crs)
    tree = STRtree(source_cells)
    # Chunk queries to keep the candidate overlap arrays bounded.
    area, mass = [], []
    for start in range(0, len(target_cells), 64):
        block = target_cells[start:start + 64]
        dst, src = tree.query(block, predicate="intersects")
        weights = shapely.area(shapely.intersection(block[dst], source_cells[src]))
        area.extend(np.bincount(dst, weights, minlength=len(block)))
        mass.extend(np.bincount(dst, weights * data[src], minlength=len(block)))
    cell_area = shapely.area(target_cells)
    valid_area = np.asarray(area, dtype=float)
    density = np.divide(mass, valid_area, out=np.zeros_like(valid_area), where=valid_area > 0)
    clipped = shapely.area(shapely.intersection(source_cells, outline))
    source_integral = math.fsum(clipped * data)
    target_integral = math.fsum(density * valid_area)
    absolute_mass = math.fsum(clipped * np.abs(data))
    metrics = {
        "source_integral": source_integral,
        "full_source_integral": math.fsum(shapely.area(source_cells) * data),
        "target_integral": target_integral,
        "relative_mass_error": abs(target_integral - source_integral) / absolute_mass if absolute_mass else 0.0,
        "valid_coverage": min(1.0, math.fsum(valid_area) / math.fsum(cell_area)),
    }
    xs, ys, crs = target
    shape = (len(ys) - 1, len(xs) - 1)
    result = {
        "epsg": crs.to_epsg(), "bounds": [xs[0], ys[-1], xs[-1], ys[0]], "nodata": None,
        "values": np.where(valid_area > 0, density, None).reshape(shape).tolist(),
        "valid_area_m2": valid_area.reshape(shape).tolist(),
        "valid_coverage": np.minimum(valid_area / cell_area, 1.0).reshape(shape).tolist(),
    }
    return metrics, result


def run(request):
    """Read a staged source and write the target grid and its coverage as JSON."""
    if request["protocol"] != "gis.extension.invoke.v1" or request["kind"] != "operator":
        raise ValueError("Expected an operator invocation")
    source, values, nodata = source_grid(request["inputs"])
    metrics, output = resample(source, values, nodata, target_grid(request["params"]))
    name = "resampled-grid.json"
    with (Path(request["output_dir"]) / name).open("x", encoding="utf-8") as file:
        json.dump(output, file, separators=(",", ":"), allow_nan=False)
    return {"value": metrics, "files": [name]}
