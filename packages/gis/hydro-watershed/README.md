---
description: "Audited D8 watershed extraction and outlet snapping from hydro flow bundles."
kind: package-bundle
---

# GIS Hydro Watershed

English | [中文](README.zh.md)

## Summary

Audited D8 watershed extraction and outlet snapping from hydro flow bundles.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Use `output_dir` only with a flow bundle. A DEM composite requires a new `composite.output` file such as `runs/basin.tif`. Mixing the two destinations returns `INVALID_REQUEST`.

For one-step screening, pass only `composite` with one metre DEM in `inputs`, a new `.tif` in `output` and zero-based outlet `row`, `column` and static `waterLevelM` in `options`. Bands store D8 codes clockwise from east, contributing cell counts including the cell, basin mask and outlet-connected depth in metres. Flats and pits terminate flow. The card reports boundary contact and inundated area. Dynamic flood routing is outside this model.

`hydro.watershed` consumes a verified `hydro-flow-bundle/1` produced by `gis-hydro-terrainflow`. It reads the bundle's D8 direction and accumulation GeoTIFFs without conditioning the DEM or recomputing flow. The input outlet is a projected metre coordinate in the exact bundle CRS. No reprojection is performed.

The nearest valid cell centre within `snap_max_distance_m` is selected. Ties use row then column order. The receipt records the requested coordinate, snapped coordinate, row, column, Euclidean distance and search limit. A point outside the valid grid, a CRS mismatch, a missing candidate, a changed bundle member or an unsupported D8 encoding is refused.

The published directory contains `watershed.gpkg`, `basin-mask.tif`, `qc.json`, `provenance.json` and `manifest.json`. The GeoPackage contains `basin` as a polygon or multipolygon, `outlet` with snap metadata, and `network` with one edge per in-basin D8 connection. `downstream_id` is null when an edge exits the basin or the source is a terminal. The network is a connectivity view of all basin cells and carries `network_threshold_cells: 1` in the manifest.

The basin mask uses 1 for the selected upstream domain, 0 for valid cells outside it and 255 for input NoData. Polygon area is checked against basin cell count times pixel area. Boundary-truncated upstream contributors are reported in QC and source history. Results are engineering outputs for the selected DEM extent and carry no hydrologic truth certification.

Use a projected outlet in the same grid. The NumPy/GDAL reader validates producer versions 1.0.0 and 1.1.0, the recorded PySheds 0.5 version and graph consistency without importing the producer. Allow up to 262,144 cells and 128 MiB output. Set the per-file input budget separately. The full connectivity layer needs an explicit contributing-area threshold for stream interpretation.

## Dev Note

The `gis.receipt.v2` card reports `selectedBasinTruncated` from the selected basin’s `qc.boundaryTruncated` readback. A false value remains explicit even when the source flow grid contains flagged cells elsewhere.

## Workflow execution

The native watershed worker requests one CPU thread. The adapter validates the digest-bound `gis.receipt.v2` facts against the staged readback before committing the basin bundle.

## Model Experience

### `hydro.watershed` receipt

#### What the model sees

A successful `hydro.watershed` call returns the snapped outlet, basin statistics, artifact references and area checks.

#### Token effect

Enabling the tool adds a fixed schema. Each call adds a JSON receipt or an error. Raster cells stay in the workspace.

#### KV Cache effect

The request prefix can be reused while the tool list stays fixed. Paths, hashes and checks vary in the appended result. Disabling the tool changes the prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
