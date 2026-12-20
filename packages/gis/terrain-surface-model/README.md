---
description: "Strict GDAL terrain surface measurements for DEM profiles, comparisons, volumes and explicit interpolation backends."
kind: package-bundle
---

# GIS Terrain Surface Model

English | [中文](README.zh.md)

## Summary

Strict GDAL terrain surface measurements for DEM profiles, comparisons, volumes and explicit interpolation backends.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`terrain.surface_model` is a bounded native GDAL adapter for projected metre DEMs. It exposes four explicit operations:

- `compare_surfaces`: exact-grid surface B minus surface A GeoTIFF and difference statistics.
- `profile`: nearest-cell DEM samples along one GeoJSON `LineString`.
- `volume_to_plane`: signed cut/fill volumes against an explicit metre baseline.
- `interpolate`: reserved for an explicitly configured GDAL Grid backend and returns `BACKEND_UNAVAILABLE` when that backend is not pinned.

Inputs are workspace-relative, self-contained GeoTIFF/GeoJSON files. The adapter rejects path traversal, symlinks, sidecars, geographic CRS, unknown elevation units, rotated grids, mismatched surfaces, empty valid domains, implicit resampling and output overwrite. Outputs are published atomically after hash and readback checks. Every successful receipt reports `scientific_validation: "UNVERIFIED"`; the plugin does not certify numerical accuracy or field truth.

The bundle is disabled by default and requires a host configuration with the absolute Python interpreter, measured GDAL version, trusted workspace roots and bounded resource limits.

## Dev Note

None.

## Workflow execution

The surface worker requests one CPU thread. Workflows declare projected metre inputs and receive a surface receipt for the selected operation.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `terrain.surface_model`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
