"""Validate global GeoAI split windows against pinned rasters and independent polygons."""
import argparse
import hashlib
import itertools
import json
import math
from pathlib import Path

import fiona
import pyproj
import rasterio
from shapely.geometry import Polygon, shape
from shapely.ops import transform


def check(condition, code):
    if not condition:
        raise ValueError(code)


def unique(pairs):
    result = dict(pairs)
    check(len(result) == len(pairs), 'DUPLICATE_KEY')
    return result


def read(path):
    data = json.loads(path.read_text(encoding='utf8'), object_pairs_hook=unique)
    json.dumps(data, allow_nan=False)
    return data


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'),
                                     allow_nan=False).encode()).hexdigest()


def pinned(root, spec):
    path = (root / spec['path']).resolve()
    check(path.is_relative_to(root.resolve()) and path.is_file(), 'PATH')
    with path.open('rb') as stream:
        check(hashlib.file_digest(stream, 'sha256').hexdigest() == spec['sha256'], 'IMAGE_LINK')
    return path


def corners(affine, window):
    x, y, w, h = window
    return Polygon([affine * p for p in ((x, y), (x+w, y), (x+w, y+h), (x, y+h))])


def inspect(root, source, target):
    image = pinned(root, source['image'])
    labels = pinned(root, source['labels'])
    check(image != labels, 'INDEPENDENT_LABELS')
    with rasterio.open(image) as raster, fiona.open(labels) as vectors:
        check(raster.crs and raster.crs.to_wkt() and raster.crs == target, 'CRS_MISMATCH')
        check(vectors.crs_wkt and pyproj.CRS(vectors.crs_wkt).equals(
            pyproj.CRS(source['labels']['crs']), ignore_axis_order=True), 'LABEL_CRS')
        project = pyproj.Transformer.from_crs(vectors.crs_wkt, target.to_wkt(), always_xy=True,
                                              allow_ballpark=False)
        affine = raster.transform
        check(all(map(math.isfinite, affine)) and not affine.is_degenerate and
              not affine.is_identity and math.isfinite(affine.determinant), 'SINGULAR')
        extent = corners(affine, (0, 0, raster.width, raster.height))
        check(extent.is_valid and extent.area > 0, 'EXTENT')
        objects = {}
        for i, feature in enumerate(vectors):
            geom = transform(project.transform, shape(feature.geometry))
            check(geom.geom_type in ('Polygon', 'MultiPolygon') and geom.is_valid and
                  geom.area > 0 and extent.covers(geom.centroid), 'LABEL_ALIGNMENT')
            objects[f"{source['id']}:{i}"] = geom
        check(objects, 'EMPTY_LABELS')
        decoded = sum(raster.read(window=win).nbytes for _, win in raster.block_windows(1))
        report = dict(width=raster.width, height=raster.height, bands=raster.count,
                      geotransform=affine.to_gdal(), pixel_size=raster.res,
                      crs=raster.crs.to_string(), wkt=raster.crs.to_wkt(), bounds=list(raster.bounds),
                      label_crs=vectors.crs.to_string(), label_wkt=vectors.crs_wkt,
                      aligned_centroids=len(objects), fully_contained=sum(extent.covers(g) for g in objects.values()),
                      compression=raster.compression.value if raster.compression else 'none',
                      image_bytes=image.stat().st_size, decoded_bytes=decoded, label_bytes=labels.stat().st_size)
        return report, affine, objects


def validate(root, plan):
    target = rasterio.crs.CRS.from_user_input(plan['crs'])
    check(target.is_projected, 'PROJECTED_CRS')
    guard, halo = plan['guard_pixels'], plan['halo_pixels']
    check(type(guard) is int and type(halo) is int and guard > 0 and guard >= halo >= 0, 'BLOCK_GUARD')
    blocks = {b['block_id']: b['partition'] for b in plan['blocks']}
    check(len(blocks) == len(plan['blocks']), 'BLOCK_SPLIT')
    images = {s['id']: s['image']['sha256'] for s in plan['sources']}
    sources = {s['id']: inspect(root, s, target) for s in plan['sources']}
    check(len(sources) == len(plan['sources']), 'SOURCE_ID')
    windows, tiles, quarantine = [], [], set()
    used = set()
    worst = 0
    for t in plan['tiles']:
        sid = t['source_id']
        info, affine, objects = sources[sid]
        check(blocks.get(t['block_id']) == t['partition'], 'BLOCK_SPLIT')
        x, y, w, h = t['window']
        top, right, bottom, left = t['padding']
        check(all(type(n) is int and n >= 0 for n in (*t['window'], *t['padding'])) and
              w*h and x+w <= info['width'] and y+h <= info['height'], 'WINDOW')
        for u, v in ((left, top), (left+w, top+h), (left+w/2, top+h/2), (left+w, top), (left, top+h)):
            i, j = (~affine) * (affine * (x+u-left, y+v-top))
            error = math.hypot(i-x+left-u, j-y+top-v)
            check(error <= .5, 'ROUNDTRIP')
            worst = max(worst, error)
        area = corners(affine, t['window'])
        # A pixel along either axis can span different map distances on rotated grids.
        unit = max(info['pixel_size'])
        windows.append((area, unit, t['partition']))
        interior = area.buffer(-halo*unit)
        ids = []
        for key, geom in objects.items():
            if interior.covers(geom):
                ids.append(key)
            elif area.intersects(geom):
                quarantine.add(key)
        check(ids, 'EMPTY_TILE')
        check(used.isdisjoint(ids), 'OBJECT_LEAK')
        used.update(ids)
        tiles.append(dict(**t, object_ids=ids, image_sha256=images[sid],
                          affine=affine.to_gdal(), crs=info['crs']))
    check({t['partition'] for t in tiles} == {'train', 'val', 'test'} and
          set(sources) == {t['source_id'] for t in tiles} and
          set(blocks) == {t['block_id'] for t in tiles}, 'PARTITIONS')
    check([t['tile_id'] for t in tiles] == sorted({t['tile_id'] for t in tiles}), 'TILE_ORDER')
    gaps = []
    for (a, u, pa), (b, v, pb) in itertools.combinations(windows, 2):
        check(a.intersection(b).area == 0, 'SPATIAL_OVERLAP')
        if pa != pb:
            gap = a.distance(b)/max(u, v)
            check(gap >= guard, 'SPATIAL_LEAK')
            gaps.append(gap)
    for _, _, objects in sources.values():
        quarantine.update(objects.keys() - used)
    check(used.isdisjoint(quarantine), 'QUARANTINE')
    split = dict(tiles=tiles, quarantined_objects=sorted(quarantine), blocks=plan['blocks'],
                 guard_pixels=guard, halo_pixels=halo, sources=plan['sources'])
    return dict(status='PASS', sources={sid: entry[0] for sid, entry in sources.items()},
                split=split, split_manifest_sha256=digest(split), min_gap_pixels=min(gaps),
                held_out_spatial_test_sha256=digest([t for t in tiles if t['partition'] == 'test']),
                roundtrip_max_px=worst)


def verify(result, frozen):
    check(result['split']['quarantined_objects'] == frozen['split']['quarantined_objects'], 'QUARANTINE')
    check(digest(frozen) == digest(result), 'FROZEN_SPLIT')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('plan', type=Path)
    parser.add_argument('--verify', type=Path, help='Check all frozen split and quarantine assignments')
    args = parser.parse_args()
    result = validate(args.plan.parent, read(args.plan))
    if args.verify:
        verify(result, read(args.verify))
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
