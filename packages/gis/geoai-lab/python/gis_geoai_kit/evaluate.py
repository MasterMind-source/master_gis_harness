"""Independent polygon scoring from inert GeoJSON values. No model or script loader."""
import json
from collections import Counter
from math import dist
from pathlib import Path

import numpy as np
from pyproj import CRS
from shapely import STRtree
from shapely.geometry import shape

from .stitch import Detection, polygon_iou


def read_detections(path):
    """Accept only JSON arrays of label, score and GeoJSON geometry, even for renamed files."""
    path = Path(path)
    if path.suffix.lower() != ".json":
        raise ValueError("Only JSON detections accepted. Pickle and model files are forbidden")
    rows = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(rows, list) or any(not isinstance(r, dict) or set(r) != {"label", "score", "geometry"}
                                         or type(r["score"]) not in (int, float) for r in rows):
        raise ValueError("Invalid detection records")
    return [Detection(r["label"], r["score"], shape(r["geometry"])) for r in rows]


def _matches(predictions, truth, threshold):
    remaining = dict(enumerate(truth))
    tree = STRtree([t.geometry for t in truth])
    for pred in predictions:
        candidates = [(polygon_iou(pred.geometry, remaining[i].geometry), i)
                      for i in tree.query(pred.geometry) if i in remaining]
        iou, index = max(candidates, default=(0, -1))
        yield pred, remaining.pop(index) if iou >= threshold else None
    for missed in remaining.values():
        yield None, missed


def _ap(predictions, truth, threshold):
    hits = [t is not None for p, t in _matches(predictions, truth, threshold) if p is not None]
    if not hits:
        return 0.0
    tp = np.cumsum(hits)
    precision = tp / np.arange(1, len(tp) + 1)
    envelope = np.maximum.accumulate(precision[::-1])[::-1]
    indices = np.searchsorted(tp * 100, np.arange(101) * len(truth))
    return float(np.append(envelope, 0)[indices].mean())


def evaluate(predictions, truth, *, affine, crs):
    """Score one common source grid. Match at IoU >= 0.50 for confusion and center errors."""
    grid = CRS.from_user_input(crs)
    if not grid.is_projected or any(a.unit_conversion_factor != 1 for a in grid.axis_info[:2]):
        raise ValueError("Center distances require a projected metre CRS")
    preds = sorted(predictions, key=lambda d: -d.score)
    truth = list(truth)
    if not truth or any(d.tile or d.label == "__background__" for d in preds + truth):
        raise ValueError("Expected stitched detections, nonempty truth and non-reserved labels")
    classes = sorted({t.label for t in truth})
    aps, pixels, metres = [], [], []
    for label in classes:
        p = [d for d in preds if d.label == label]
        t = [d for d in truth if d.label == label]
        aps.append([_ap(p, t, i / 100) for i in range(50, 100, 5)])
        for pred, target in _matches(p, t, 0.5):
            if pred and target:
                a, b = pred.geometry.centroid.coords[0], target.geometry.centroid.coords[0]
                pixels.append(dist(a, b))
                metres.append(dist(affine.to_map(*a), affine.to_map(*b)))
    confusion = {}
    for p, t in _matches(preds, truth, 0.5):
        counts = confusion.setdefault(t.label if t else "__background__", Counter())
        counts[p.label if p else "__background__"] += 1

    def errors(values):
        return {f"P{q}": float(np.percentile(values, q)) if values else None for q in (50, 95)}

    return {"mAP@0.50": float(np.mean(np.array(aps)[:, 0])), "mAP@0.50:0.95": float(np.mean(aps)),
            "center_px": errors(pixels), "center_m": errors(metres), "matched": len(pixels),
            "confusion": {key: dict(value) for key, value in confusion.items()}}
