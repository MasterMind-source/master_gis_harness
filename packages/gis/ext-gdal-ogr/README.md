---
description: "Bounded GDAL/OGR provider adapter with a fixed algorithm allowlist."
kind: package-reference
---

# GIS GDAL/OGR provider adapter

English | [中文](README.zh.md)

## Summary

Bounded GDAL/OGR provider adapter with a fixed algorithm allowlist.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`gis_ext_gdal_ogr.run` is a bounded provider adapter for four fixed algorithms.

- `gdal.info.raster` reads a local raster descriptor.
- `gdal.translate.raster` writes a new GeoTIFF and optionally selects bands.
- `gdal.warp.raster` writes a new GeoTIFF after an explicit EPSG target and resampling choice.
- `ogr.translate.vector` copies one named local vector layer into a new GeoPackage.

The adapter uses GDAL in the Linux worker. Set `python` to an absolute Linux path and `workspaceRoot` to the canonical host directory, including the drive on Windows. It does not accept arbitrary argv, SQL, expressions, URLs, VFS paths, driver names, or overwrite an existing destination. Outputs are reopened and hashed before publication. Scientific validation remains `UNVERIFIED`.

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
