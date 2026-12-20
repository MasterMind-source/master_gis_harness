"""CPU raster preparation on frozen whole-scene spatial splits."""
from itertools import pairwise
from math import isfinite

import numpy as np
from pyproj import CRS
from shapely import get_coordinates, union_all
from shapely.affinity import translate
from shapely.geometry import box, mapping, shape

from .evaluate import evaluate
from .projection import Affine, Projection
from .scaffold import asset, read_json, roots, sample_id, write_results
from .split import spatial_block_split
from .stitch import Detection, stitch
from .tiling import tiles


def _array(root, path):
    array = np.lib.format.open_memmap(asset(root, path, "npy"), mode="r")
    if array.dtype.kind not in "buif" or not array.size:
        raise ValueError("Use nonempty, real-valued NPY arrays")
    return array


def _scene(root, row, task, grid, seen_paths):
    key = sample_id(row["id"])
    if CRS.from_user_input(row.get("crs", grid)) != grid:
        raise ValueError("Use a common CRS for every scene")
    transform = row["affine"]
    if not isinstance(transform, list) or len(transform) != 6 or any(type(value) not in (int, float) for value in transform):
        raise ValueError("Each scene needs a numeric GDAL affine")
    affine = Affine(*transform)
    projection = Projection(affine, grid, grid)
    paths = row["rasters"]
    if not isinstance(paths, list) or len(paths) != (2 if task == "change_detection" else 1):
        raise ValueError("Use two aligned acquisitions for change detection and one raster for other tasks")
    data = [_array(root, path) for path in paths]
    if len(set(paths)) != len(paths) or seen_paths.intersection(paths):
        raise ValueError("Use distinct raster assets for each acquisition and scene")
    seen_paths.update(paths)
    if data[0].ndim not in (2, 3) or any(a.shape != data[0].shape for a in data):
        raise ValueError("Use aligned row/column or channel/row/column rasters on the declared grid")
    height, width = data[0].shape[-2:]
    footprint = projection.project_box(0, 0, width, height)
    if not footprint.is_valid or not isfinite(footprint.area) or footprint.area <= 0:
        raise ValueError("Use a finite scene footprint with positive area")
    mask_path, mask, truth = None, None, []
    if task == "object_detection":
        objects = row["objects"]
        if not isinstance(objects, list):
            raise ValueError("Use an array of scene-pixel object polygons")
        for item in objects:
            geom = shape(item["geometry"])
            label = sample_id(item["label"])
            if geom.has_z or geom.has_m or not np.isfinite(get_coordinates(geom)).all() or not box(0, 0, width, height).covers(geom):
                raise ValueError("Use finite 2D object polygons within the scene pixel grid")
            truth.append(Detection(label, 1.0, geom))
    else:
        mask_path = row["mask"]
        mask = _array(root, mask_path)
        if mask.shape != (height, width) or mask.dtype.kind not in "bui":
            raise ValueError("Use an integer mask aligned to the scene grid")
        if mask_path in seen_paths:
            raise ValueError("Use a distinct mask asset for each scene")
        seen_paths.add(mask_path)
        if task == "change_detection" and (mask.min() < -1 or mask.max() > 1):
            raise ValueError("Use -1 (ignore), 0 (stable) and 1 (change) in the change mask")
        if task == "semantic_segmentation" and mask.min() < -1:
            raise ValueError("Use nonnegative class IDs and -1 (ignore) in the semantic mask")
    return dict(id=key, paths=paths, affine=affine, data=data, mask=mask, truth=truth,
                footprint=footprint, width=width, height=height, mask_path=mask_path)


def _prepare(scene, config, grid):
    windows = []
    detections = []
    affine = scene["affine"]
    width, height = scene["width"], scene["height"]
    roundtrip_error = 0.0
    for tile in tiles(affine, width, height, config["tileSize"], config["tileOverlap"]):
        dx, dy = tile.offset
        x, y = tile.affine.to_map(0, 0)
        px, py = affine.to_pixel(x, y)
        error = max(abs(px - dx), abs(py - dy))
        if not isfinite(error) or error > 1e-5:
            raise ValueError("Tile affine cannot recover its source pixel offset")
        roundtrip_error = max(roundtrip_error, error)
        if any(not np.isfinite(tile.extract(array)).all() for array in scene["data"]):
            raise ValueError("Replace nonfinite image samples before tiling")
        row = dict(col=tile.col, row=tile.row, width=tile.width, height=tile.height,
                   padding=tile.padding, affine=tile.affine.gdal)
        mask = scene["mask"]
        if mask is not None:
            chunk = mask[tile.row:tile.row + tile.height, tile.col:tile.col + tile.width]
            row["validLabelPixels"] = int(np.count_nonzero(chunk != -1))
        else:
            row["objects"] = []
            extent = box(tile.col, tile.row, tile.col + tile.width, tile.row + tile.height)
            for obj in scene["truth"]:
                cut = obj.geometry.intersection(extent)
                if cut.area > 0:
                    if cut.geom_type == "GeometryCollection":
                        cut = union_all([geom for geom in cut.geoms if geom.area > 0])
                    geom = translate(cut, -dx, -dy)
                    row["objects"].append(dict(label=obj.label, geometry=mapping(geom)))
                    detections.append(Detection(obj.label, 1.0, geom, tile))
        windows.append(row)
    # Count coverage from source windows so overlap and padding never inflate the result.
    axes = (sorted({(row["col"], row["width"]) for row in windows}),
            sorted({(row["row"], row["height"]) for row in windows}))
    for dimension, axis in zip((width, height), axes):
        if axis[0][0] != 0 or sum(axis[-1]) != dimension or any(
                start + size < next_start for (start, size), (next_start, _) in pairwise(axis)):
            raise ValueError("Tiles leave gaps in the source grid")
    qc = dict(tileCount=len(windows), affineRoundtripPx=roundtrip_error)
    if scene["truth"]:
        qc["labelStitchQc"] = evaluate(stitch(detections), scene["truth"], affine=affine, crs=grid)
    if scene["mask"] is not None:
        classes, counts = np.unique(scene["mask"], return_counts=True)
        qc["classPixels"] = dict(zip(classes.tolist(), counts.tolist()))
    return windows, qc


def run(config):
    """Validate labels, split full footprints, and write tile windows and JSON QC."""
    root, output = roots()
    task = config["task"]
    if task not in ("object_detection", "semantic_segmentation", "change_detection"):
        raise ValueError("Unsupported vision task")
    data = read_json(asset(root, config["inputPath"], "json"))
    grid = CRS.from_user_input(data["crs"])
    seen_paths = set()
    scenes = [_scene(root, row, task, grid, seen_paths) for row in data["scenes"]]
    split = spatial_block_split(
        [dict(id=scene["id"], image_id=scene["id"], geometry=mapping(scene["footprint"])) for scene in scenes],
        crs=grid, block_size=config["blockSize"], buffer=config["buffer"], seed=config["seed"],
    )
    by_id = {scene["id"]: scene for scene in scenes}
    prepared, quality = [], {}
    for group in ("train", "val", "test"):
        for entry in split[group]:
            scene = by_id[entry["id"]]
            windows, qc = _prepare(scene, config, grid)
            prepared.append(dict(id=scene["id"], split=group, rasters=scene["paths"], mask=scene["mask_path"],
                                 width=scene["width"], height=scene["height"], tiles=windows))
            quality[scene["id"]] = qc
    documents = {
        "eval-vision-tiles.json": dict(task=task, config=config, split=split, scenes=prepared),
        "eval-vision-fit.json": dict(task=task, crs=split["crs"], tileSize=config["tileSize"],
                                     tileOverlap=config["tileOverlap"],
                                     scenes=[scene for scene in prepared if scene["split"] in ("train", "val")]),
        "eval-vision-qc.json": dict(task=task, scenes=quality, quarantined=len(split["quarantine"])),
    }
    write_results(output, documents=documents, metrics={
        "prepared_scenes": len(prepared), "quarantined_scenes": len(split["quarantine"]),
        "tiles": sum(row["tileCount"] for row in quality.values()),
    })
