"""Class-aware polygon stitching in the source pixel grid of a single raster."""
from dataclasses import dataclass, replace
from math import isfinite

from shapely import Polygon, MultiPolygon, STRtree, box, set_precision, union_all
from shapely.affinity import translate

from .tiling import Tile


@dataclass(frozen=True)
class Detection:
    """Tile-local coordinates if tile is present, otherwise source pixel coordinates."""
    label: str
    score: float
    geometry: Polygon | MultiPolygon
    tile: Tile | None = None

    def __post_init__(self):
        if (not isinstance(self.label, str) or not self.label or not 0 <= self.score <= 1 or
                not isinstance(self.geometry, (Polygon, MultiPolygon)) or
                not self.geometry.is_valid or not isfinite(self.geometry.area) or self.geometry.area <= 0):
            raise ValueError("Invalid detection")


def polygon_iou(a, b):
    intersection = a.intersection(b).area
    return intersection / (a.area + b.area - intersection)


def polygon_nms(detections):
    """Stable score order. Retain IoU equal to 0.50."""
    ranked = sorted(detections, key=lambda d: -d.score)
    tree = STRtree([item.geometry for item in ranked])
    kept, suppressed = [], set()
    for i, item in enumerate(ranked):
        if i in suppressed:
            continue
        kept.append(item)
        for j in tree.query(item.geometry):
            if j > i and ranked[j].label == item.label and polygon_iou(item.geometry, ranked[j].geometry) > 0.5:
                suppressed.add(j)
    return kept


def stitch(detections):
    """Remove padding and join same-class fragments sharing a line on adjacent tile edges.

    Use integer grid offsets before projecting the result, avoiding CRS roundoff at seams.
    Overlapping windows contribute duplicate candidates for NMS.
    """
    pieces = []
    source = None
    for item in detections:
        tile = item.tile
        if tile is None:
            raise ValueError("Supply tile-local detections")
        dx, dy = tile.offset
        origin = tile.affine.shifted(-dx, -dy)
        if source and any(abs(a - b) > 1e-8 for a, b in zip(source.gdal, origin.gdal)):
            raise ValueError("Mixed source grids")
        source = origin
        # Restore shared edges after a CRS round trip, to 10 nanometres on a 1 m pixel.
        cut = set_precision(item.geometry, 1e-8).intersection(tile.valid)
        if cut.area == 0:
            continue
        if cut.geom_type == "GeometryCollection":
            cut = union_all([g for g in cut.geoms if g.area > 0])
        geom = translate(cut, dx, dy)
        extent = box(tile.col, tile.row, tile.col + tile.width, tile.row + tile.height)
        pieces.append((replace(item, geometry=geom, tile=None), extent))

    tree = STRtree([d.geometry for d, _ in pieces])
    merged, visited = [], set()
    for start in range(len(pieces)):
        if start in visited:
            continue
        pending = [start]
        visited.add(start)
        group = []
        while pending:
            current, extent = pieces[pending.pop()]
            group.append(current)
            for index in tree.query(current.geometry):
                if index in visited:
                    continue
                other, bounds = pieces[index]
                if current.label != other.label or not extent.touches(bounds):
                    continue
                seam = extent.intersection(bounds)
                if seam.intersection(current.geometry).intersection(other.geometry).length > 0:
                    pending.append(index)
                    visited.add(index)
        merged.append(replace(group[0], score=max(d.score for d in group),
                              geometry=union_all([d.geometry for d in group])))
    return polygon_nms(merged)
