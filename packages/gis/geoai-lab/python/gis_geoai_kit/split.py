"""One deterministic metric grid for footprints from every image and acquisition."""
from hashlib import sha256
from itertools import combinations
from math import floor, isfinite

from pyproj import CRS
from shapely import STRtree, box
from shapely.geometry import mapping, shape


def require_spatial_blocks(blocks):
    """Count only non-empty blocks after edge and buffer exclusions."""
    if len(blocks) < 4:
        raise ValueError(f"Need at least 4 non-empty spatial blocks after quarantine, got {len(blocks)}")


def assert_isolated(plan):
    """Recheck full footprints against other sets, including zero-buffer intersections."""
    sets = {key: [shape(row["geometry"]) for row in plan[key]] for key in ("train", "val", "test")}
    for a, b in combinations(sets, 2):
        if not sets[a] or not sets[b]:
            continue
        tree = STRtree(sets[b])
        for geom in sets[a]:
            nearest = sets[b][tree.nearest(geom)]
            if geom.intersects(nearest) or geom.distance(nearest) < plan["buffer"]:
                raise AssertionError(f"Spatial leakage between {a} and {b}")


def spatial_block_split(samples, *, crs, block_size, buffer, ratios=(0.7, 0.15, 0.15), seed=0):
    """Split GeoJSON footprint records already aligned to a common projected metre CRS.

    Each record supplies image_id, id and geometry. The grid origin is (0, 0).
    Reserve half the buffer on every side, including edges between like sets.
    """
    grid = CRS.from_user_input(crs)
    if not grid.is_projected or any(axis.unit_conversion_factor != 1 for axis in grid.axis_info[:2]):
        raise ValueError("Use a projected metre CRS")
    if (not isfinite(block_size) or not 0 <= buffer < block_size or len(ratios) != 3 or
            not all(isfinite(r) and r > 0 for r in ratios)):
        raise ValueError("Invalid split parameters")
    plan = dict(crs=grid.to_string(), block_size=block_size, buffer=buffer, seed=seed,
                ratios=list(ratios), train=[], val=[], test=[], quarantine=[])
    blocks, ids = {}, set()
    for sample in samples:
        key = (sample["image_id"], sample["id"])
        geom = shape(sample["geometry"])
        if (key in ids or geom.is_empty or not geom.is_valid or
                CRS.from_user_input(sample.get("crs", grid)) != grid):
            raise ValueError("Duplicate sample, invalid footprint or mixed CRS")
        ids.add(key)
        x, y, _, _ = geom.bounds
        i, j = floor(x / block_size), floor(y / block_size)
        row = dict(image_id=key[0], id=key[1], block=[i, j], geometry=mapping(geom))
        cell = box(i * block_size, j * block_size, (i + 1) * block_size, (j + 1) * block_size)
        if not cell.contains_properly(geom) or geom.distance(cell.boundary) < buffer / 2:
            plan["quarantine"].append(dict(row, reason="block_edge_or_buffer"))
        else:
            blocks.setdefault((i, j), []).append(row)
    require_spatial_blocks(blocks)
    ordered = sorted(blocks, key=lambda cell: sha256(f"{seed}:{cell}".encode()).digest())
    n = len(ordered)
    train = max(1, min(n - 2, round(n * ratios[0] / sum(ratios))))
    val = max(1, min(n - train - 1, round(n * ratios[1] / sum(ratios))))
    for k, cell in enumerate(ordered):
        group = "train" if k < train else "val" if k < train + val else "test"
        plan[group].extend(blocks[cell])
    assert_isolated(plan)
    return plan
