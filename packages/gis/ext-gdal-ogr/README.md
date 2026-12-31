---
description: "Inspect, translate, reproject, derive terrain rasters, clip or contour local datasets with GDAL and OGR."
kind: package-reference
---

# GIS GDAL/OGR provider adapter

English | [中文](README.zh.md)

## Summary

Inspect, translate, reproject, derive terrain rasters, clip or contour local datasets with GDAL and OGR.

## Table of Contents

- [Usage](#usage)
- [Choose a recipe](#choose-a-recipe)
- [Troubleshoot a call](#troubleshoot-a-call)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

For coordinate CSV input, check `gis_io_convert.batch` availability. Its table composite requires UTF-8 and confirmed EPSG:4326 coordinates. If unavailable, request a prepared spatial GeoPackage.

`gis_ext_gdal_ogr.run` supports these legacy calls.

- `gdal.info.raster` reads a local raster descriptor. Pass only `algorithm_id` and `input`. Even with an explicit recipe, omit `format` and `output`.
- `gdal.translate.raster` writes a new GeoTIFF and optionally selects bands.
- `gdal.warp.raster` writes a new GeoTIFF after an explicit EPSG target and resampling choice.
- `ogr.translate.vector` copies one named local vector layer into a new GeoPackage.

The adapter uses GDAL in the Linux worker. Set `python` to an absolute Linux path and `workspaceRoot` to the canonical host directory, including the drive on Windows. It does not accept arbitrary argv, SQL, expressions, URLs, VFS paths, driver names, or overwrite an existing destination. Outputs are reopened and hashed before publication. Receipts preserve workspace-relative file paths and replace absolute paths in CRS names with `[redacted]`. Scientific validation remains `UNVERIFIED`.

## Choose a recipe

The builtin recipes also expose `gdal.dem.slope`, `gdal.dem.hillshade`, `gdal.clip.raster`, `gdal.cutline.raster`, `gdal.contour.vector`, `ogr.reproject.vector` and `ogr.clip.vector`. Use `algorithm_id` for the operation, `params` for its bounded options, and a fresh output path. Recipe calls use a single GeoTIFF or GeoPackage. Raster cutline calls also require `cutline` and `cutlineLayer` for a local polygon GeoPackage.

See the [recipe definitions](src/recipes.json) for parameter names, bounds and defaults. For a builtin recipe, an omitted `assetSnapshotDigest` selects the packaged family. If you supply the digest, it must match that family.

For an installed [Recipe pack](../asset-registry/README.md), set `assetRegistryRoot` to the canonical registry directory. Supply the pack ID in `recipePack`, the manifest filename stem in `recipe`, and the exact `assetSnapshotDigest`. The pack may narrow the builtin parameter bounds and set defaults for an approved operation. The host and worker verify the same snapshot before execution, and the receipt records the selected algorithm and digest.

<a id="troubleshoot-a-call"></a>
## Troubleshoot a call

The Host discards worker messages and supplies guidance from recognized error codes. For `PATH_DENIED`, check workspace access and the input and output paths. Path examples are relative to your Session workspace.

- **Path.** Use an existing input file such as `data/input.gpkg`. For a write, select an unused output such as `out/result.tif` in an existing directory.
- **Format.** Use the dataset type the operation expects. Recipe inputs use single-file GeoTIFF (`.tif` or `.tiff`) or GeoPackage (`.gpkg`). For a write, use the operation's format and a matching recipe output extension. To prepare GeoJSON with an optional attribute CSV, use [schema-clean](../schema-clean/README.md). Run `dataset.schema_validate`, then write a fresh GeoPackage with `dataset.attributes.clean`. Pass `join` to attach CSV attributes.
- **Layer.** Set `layer` to the exact name of an existing vector layer. For a raster cutline, set `cutlineLayer` to a nonempty polygon layer with a declared CRS in a file such as `data/mask.gpkg`.
- **Parameters.** Use the names, types and bounds in the recipe definition. For clip bounds, set `west` below `east` and `south` below `north`.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_gdal_ogr.run`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
