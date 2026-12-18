# Global spatial split validation

English | [中文](README.zh.md)

With Python 3.11+, Rasterio, Fiona, pyproj and Shapely, run `python validate_contract.py plan.json > frozen.json` and then `python validate_contract.py plan.json --verify frozen.json`. Run `python test_validate_contract.py` for local fixtures.

Set a projected `crs`, positive `guard_pixels` and nonnegative `halo_pixels` up to the guard. Each entry in `sources` needs a unique `id`, an `image` and independent `labels`, each with relative `path` and `sha256`. Declare the original label `crs` inside `labels`. All images must use the common CRS. The checker verifies label CRS before transforming polygons in XY order. Every centroid must land inside its raster.

Assign each global `block_id` to one `partition` in `blocks`. List `tiles` by increasing unique `tile_id`, with `source_id`, `block_id`, `partition`, pixel `window` ordered by column, row, width and height, and `padding` ordered by top, right, bottom and left. Cover train, val and test. Rotated footprints must have zero intersection area. Across partitions the minimum gap uses the larger pixel size. Objects touching a tile without fitting its interior after halo removal enter quarantine. Frozen IDs use the source ID and zero-based feature order.
