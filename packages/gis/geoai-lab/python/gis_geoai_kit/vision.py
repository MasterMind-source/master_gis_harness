"""CPU raster preparation on frozen geographic splits."""
from contextlib import ExitStack
from hashlib import file_digest, sha256
from itertools import pairwise
from math import ceil, floor, isfinite
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from pyproj import CRS
from shapely import get_coordinates, union_all
from shapely.affinity import translate
from shapely.geometry import box, mapping, shape

from .evaluate import evaluate
from .projection import Affine, Projection
from .scaffold import asset, encode_document, read_json, roots, sample_id, write_results
from .split import require_spatial_blocks, spatial_block_split
from .stitch import Detection, stitch
from .tiling import tiles, window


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


def _north_up(transform):
    if not isinstance(transform, list) or len(transform) != 6 or any(type(v) not in (float, int) for v in transform):
        raise ValueError("Use a numeric GDAL affine for each regression grid")
    affine = Affine(*transform)
    if affine.a <= 0 or affine.e >= 0 or affine.b or affine.d:
        raise ValueError("Use north-up regression grids in the manifest CRS")
    return affine


def _regression_source(root, ref, seen, dimensions):
    if not isinstance(ref, dict) or not {"path", "affine"} <= ref.keys() <= {"path", "affine", "nodata"}:
        raise ValueError("Each regression input needs an NPY path and affine in the scene CRS")
    path = ref["path"]
    if path in seen:
        raise ValueError("Use a distinct NPY asset for each regression input")
    seen.add(path)
    data = _array(root, path)
    nodata = ref.get("nodata")
    if data.ndim not in dimensions or nodata is not None and (type(nodata) not in (int, float) or not isfinite(nodata)):
        raise ValueError("Use aligned numeric NPY dimensions and a finite nodata sentinel when supplied")
    return data, _north_up(ref["affine"]), nodata


def _interior(affine, shape, bounds, *, strict=False):
    """Find the source pixels whose full geographic footprint belongs to these bounds."""
    left, bottom, right, top = bounds
    lo = floor if strict else ceil
    hi = ceil if strict else floor
    col = max(0, lo((left - affine.x0) / affine.a) + strict)
    row = max(0, lo((top - affine.y0) / affine.e) + strict)
    end_col = min(shape[-1], hi((right - affine.x0) / affine.a) - strict)
    end_row = min(shape[-2], hi((bottom - affine.y0) / affine.e) - strict)
    # Guard the represented edges against rounding at native pixel boundaries.
    col += affine.x0 + col * affine.a < left
    row += affine.y0 + row * affine.e > top
    end_col -= affine.x0 + end_col * affine.a > right
    end_row -= affine.y0 + end_row * affine.e < bottom
    if end_col > col and end_row > row:
        return window(affine, col, row, end_col - col, end_row - row)
    return None


def _bounds(region):
    left, top = region.affine.to_map(0, 0)
    right, bottom = region.affine.to_map(region.width, region.height)
    return left, bottom, right, top


def _regression_blocks(root, scenes, grid, config):
    size, buffer = config["blockSize"], config["buffer"]
    if (type(size) not in (int, float) or type(buffer) not in (int, float) or
            not isfinite(size) or not 0 <= buffer < size):
        raise ValueError("Use a positive spatial block size and a smaller nonnegative buffer")
    seen, scene_ids, samples, blocks = set(), set(), [], {}
    channels = None
    for index, scene in enumerate(scenes):
        key = sample_id(scene["id"])
        if key in scene_ids or CRS.from_user_input(scene.get("crs", grid)) != grid:
            raise ValueError("Use distinct scene IDs and a common projected CRS")
        scene_ids.add(key)
        affine = _north_up(scene["affine"])
        height, width = scene["height"], scene["width"]
        if any(type(n) is not int or not 1 <= n < 2**53 for n in (width, height)):
            raise ValueError("Use positive source grid dimensions")
        if not isinstance(scene["rasters"], list):
            raise ValueError("Supply an ordered array of feature rasters")
        rasters = [_regression_source(root, ref, seen, (2, 3)) for ref in scene["rasters"]]
        bands = sum(data.shape[0] if data.ndim == 3 else 1 for data, _, _ in rasters)
        if bands == 0 or channels is not None and bands != channels:
            raise ValueError("Supply the same ordered feature bands in every regression scene")
        channels = bands
        labels = _regression_source(root, scene["labels"], seen, (2,))
        mask = None
        if "mask" in scene:
            path = scene["mask"]
            if path in seen:
                raise ValueError("Use a distinct validity mask asset for each scene")
            seen.add(path)
            mask = _array(root, path)
            if mask.shape != labels[0].shape or mask.dtype.kind not in "bui":
                raise ValueError("Use a binary mask on the native label grid")
        left, bottom, right, top = _bounds(window(affine, 0, 0, width, height))
        if (not all(map(isfinite, (left, bottom, right, top))) or
                max(affine.a, -affine.e) >= size - buffer):
            raise ValueError("Use a finite source grid with pixels smaller than buffered spatial blocks")
        cols = range(floor(left / size), ceil(right / size))
        rows = range(floor(bottom / size), ceil(top / size))
        if (cols.stop - cols.start) * (rows.stop - rows.start) > 65536:
            raise ValueError("Use a smaller source extent or larger spatial blocks")
        half = buffer / 2
        for i in cols:
            for j in rows:
                bounds = (i * size + half, j * size + half, (i + 1) * size - half, (j + 1) * size - half)
                region = _interior(affine, (height, width), bounds, strict=buffer == 0)
                if region is None:
                    continue
                extent = _bounds(region)
                # A retained block needs a complete native pixel from every input grid.
                crops = [_interior(transform, array.shape, extent) for array, transform, _ in (*rasters, labels)]
                if any(crop is None for crop in crops):
                    continue
                block_id = f"{index}-{i}-{j}"
                sample_id(block_id)
                samples.append(dict(id=block_id, image_id=key, geometry=mapping(box(*extent))))
                blocks[block_id] = (region, list(zip((*rasters, labels), crops)), mask)
    split = spatial_block_split(samples, crs=grid, block_size=size, buffer=buffer, seed=config["seed"])
    return split, blocks, channels


def _warp_regression(block):
    from scipy.ndimage import map_coordinates

    region, sources, mask = block
    grid = region.affine
    x = grid.x0 + (np.arange(region.width) + 0.5) * grid.a
    y = grid.y0 + (np.arange(region.height) + 0.5) * grid.e
    valid = np.ones((region.height, region.width), dtype=bool)
    resampled = []
    for index, ((data, _, nodata), crop) in enumerate(sources):
        source_grid = crop.affine
        source_cols = (x - source_grid.x0) / source_grid.a
        source_rows = (y - source_grid.y0) / source_grid.e
        in_cols = (0 <= source_cols) & (source_cols < crop.width)
        in_rows = (0 <= source_rows) & (source_rows < crop.height)
        coords = np.meshgrid(source_rows - 0.5, source_cols - 0.5, indexing="ij")
        cut = data[..., crop.row:crop.row + crop.height, crop.col:crop.col + crop.width]
        eligibility = None
        if mask is not None and index == len(sources) - 1:
            eligibility = mask[crop.row:crop.row + crop.height, crop.col:crop.col + crop.width]
            if not ((eligibility == 0) | (eligibility == 1)).all():
                raise ValueError("Regression validity masks must contain only 0 and 1")
        for band in cut if cut.ndim == 3 else (cut,):
            usable = np.isfinite(band)
            if nodata is not None:
                usable &= band != nodata
            if eligibility is not None:
                usable &= eligibility != 0
            # Normalize bilinear weights over valid neighbours. Nearest validity gates the output.
            weight = map_coordinates(usable.astype(np.float64), coords, order=1, mode="nearest")
            values = map_coordinates(np.where(usable, band, 0), coords, order=1, mode="nearest", output=np.float64)
            np.divide(values, weight, out=values, where=weight > 0)
            band_valid = map_coordinates(usable, coords, order=0, mode="nearest") & (weight > 0)
            band_valid &= in_rows[:, None] & in_cols
            valid &= band_valid
            values[~band_valid] = 0
            with np.errstate(over="raise"):
                resampled.append(values.astype(np.float32))
    resampled[-1][~valid] = 0
    return np.stack(resampled[:-1]), resampled[-1], valid.astype(np.uint8)


def _write_regression_group(output, group, rows, blocks, channels, size, overlap):
    regions = [blocks[entry["id"]][0] for entry in rows]
    step = size - overlap
    count = sum(len(range(0, max(1, r.width - overlap), step)) *
                len(range(0, max(1, r.height - overlap), step)) for r in regions)
    shapes = ((count, channels, size, size), (count, size, size), (count, size, size))
    dtypes = (np.dtype("<f4"), np.dtype("<f4"), np.dtype("u1"))
    names = ("rasters", "labels", "mask")
    prefix = "holdout" if group == "test" else group
    files = {role: output / f"eval-{prefix}-{role}.npy" for role in names}
    windows = []
    effective = set()
    with ExitStack() as stack:
        streams = []
        for role, shape, dtype in zip(names, shapes, dtypes):
            if count > 65536 or count * size**2 * (channels if role == "rasters" else 1) * dtype.itemsize + 128 > 96 * 2**20:
                raise ValueError("Frozen regression arrays exceed the scoring size limit")
            stream = stack.enter_context(files[role].open("xb"))
            np.lib.format.write_array_header_1_0(stream, dict(shape=shape, descr=dtype.str, fortran_order=False))
            streams.append(stream)
        for entry in rows:
            key = entry["id"]
            block = blocks[key]
            region, _, _ = block
            arrays = _warp_regression(block)
            if arrays[2].any():
                effective.add(tuple(entry["block"]))
            for tile in tiles(region.affine, region.width, region.height, size, overlap):
                for stream, array, dtype in zip(streams, arrays, dtypes):
                    stream.write(tile.extract(array).astype(dtype, copy=False).tobytes())
                if group in ("val", "test"):
                    windows.append(dict(id=key, row=region.row + tile.row, col=region.col + tile.col))
    if not effective:
        raise ValueError(f"Regression {group} split needs valid feature and label pixels")
    return files, windows, count, effective


def _sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _regression(root, output, data, grid, config):
    """Freeze train/val NPY and separate digest-bound holdout on the original source grid.

    Scenes declare width, height and GDAL affine for the reference pixel grid.
    rasters (ordered inputs) and labels (one 2D target) use {path, affine, nodata?}
    in the same north-up metre CRS. An optional mask path is on the label grid.
    The fit manifest binds the split digest and train/val assets. Holdout references
    are relative to the published experiment directory.
    """
    unit = config["unit"]
    size, overlap = config.get("tileSize", 256), config.get("tileOverlap", 32)
    if (not isinstance(unit, str) or not 1 <= len(unit) <= 64 or not unit.isprintable() or unit != unit.strip() or
            type(size) is not int or size not in (64, 128, 256, 512, 640, 768, 1024) or
            type(overlap) is not int or not 0 <= overlap < size):
        raise ValueError("Use a physical target unit and valid regression tile dimensions")
    split, blocks, channels = _regression_blocks(root, data["scenes"], grid, config)
    with TemporaryDirectory(dir=output) as stage:
        stage = Path(stage)
        fit = dict(task=config["task"], crs=split["crs"], unit=unit, tileSize=size, tileOverlap=overlap, assetSha256={})
        totals = {}
        effective = set()
        for group in ("train", "val"):
            files, windows, totals[group], cells = _write_regression_group(stage, group, split[group], blocks, channels, size, overlap)
            effective.update(cells)
            fit[group] = {role: f"eval/{group}-{role}.npy" for role in files}
            if group == "val":
                files["windows"] = stage / "eval-val-windows.json"
                files["windows"].write_bytes(encode_document(windows))
                fit[group]["windows"] = "eval/val-windows.json"
            fit["assetSha256"].update({fit[group][role]: _sha256(path) for role, path in files.items()})
        files, windows, totals["test"], cells = _write_regression_group(stage, "test", split["test"], blocks, channels, size, overlap)
        require_spatial_blocks(effective | cells)
        for role, document in (("split", split), ("windows", windows)):
            raw = encode_document(document)
            if len(raw) > 8 * 2**20:
                raise ValueError("Frozen regression holdout metadata exceeds the scoring size limit")
            files[role] = stage / f"eval-holdout-{role}.json"
            files[role].write_bytes(raw)
        holdout = {role: dict(path=f"holdout/{role}{path.suffix}", sha256=_sha256(path)) for role, path in files.items()}
        fit["splitSha256"] = holdout["split"]["sha256"]
        write_results(stage, documents={
            "eval-vision-fit.json": fit,
            "eval-vision-holdout.json": dict(task=config["task"], unit=unit, holdout=holdout),
        }, metrics={f"{group}_tiles": count for group, count in totals.items()})
        published = []
        try:
            for path in stage.iterdir():
                target = output / path.name
                target.hardlink_to(path)
                published.append(target)
                path.unlink()
        except OSError:
            for path in published:
                path.unlink()
            raise


def run(config):
    """Validate labels, split full footprints, and write tile windows and JSON QC."""
    root, output = roots()
    task = config["task"]
    if task not in ("object_detection", "semantic_segmentation", "change_detection", "continuous_regression"):
        raise ValueError("Unsupported vision task")
    data = read_json(asset(root, config["inputPath"], "json"))
    grid = CRS.from_user_input(data["crs"])
    if task == "continuous_regression":
        _regression(root, output, data, grid, config)
        return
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
        "eval-holdout-split.json": split,
        "eval-vision-tiles.json": dict(task=task, config=config, split=split, scenes=prepared),
        "eval-vision-fit.json": dict(task=task, crs=split["crs"], tileSize=config["tileSize"],
                                     tileOverlap=config["tileOverlap"], splitSha256=sha256(encode_document(split)).hexdigest(),
                                     scenes=[scene for scene in prepared if scene["split"] in ("train", "val")]),
        "eval-vision-qc.json": dict(task=task, scenes=quality, quarantined=len(split["quarantine"])),
    }
    write_results(output, documents=documents, metrics={
        "prepared_scenes": len(prepared), "quarantined_scenes": len(split["quarantine"]),
        "tiles": sum(row["tileCount"] for row in quality.values()),
    })
