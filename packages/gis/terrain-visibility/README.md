---
description: "Strict GDAL viewshed and line-of-sight analysis for projected metre DEM GeoTIFFs."
kind: package-bundle
---

# GIS Terrain Visibility

English | [中文](README.zh.md)

## Summary

Strict GDAL viewshed and line-of-sight analysis for projected metre DEM GeoTIFFs.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Use `terrain.visibility` to calculate terrain visibility from a DEM with GDAL 3.11 `ViewshedGenerate`.

Choose one of the supported operations.

- `viewshed`: writes a new Byte GeoTIFF whose cells are visible (`1`), blocked (`0`) or unknown (`255`).
- `line_of_sight`: writes a new JSON artifact with `visible`, `blocked` or `indeterminate` status.

Inputs are workspace-relative, self-contained single-band GeoTIFFs in a projected metre EPSG CRS. The worker rejects geographic CRS, rotated grids, scale/offset DEMs, unsafe paths, symlinks, output replacement, network access and unbounded resources. The backend is explicit (`gdal_viewshed`); no silent GRASS fallback is used.

The receipt records source/output hashes, grid identity, observer and target ground elevations, curvature/refraction settings, backend version and readback QC. Visibility is a model result over the supplied DEM and assumptions; it is not a real-world safety or propagation guarantee. Scientific validation remains unverified.

## Dev Note

None.

## Workflow execution

The visibility worker requests one CPU thread. Workflows bind the observer and any target to the coordinate reference system and metre units of the DEM.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `terrain.visibility`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
