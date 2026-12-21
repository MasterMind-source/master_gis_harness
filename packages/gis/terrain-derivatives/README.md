---
description: "Strict GDAL slope and aspect derivatives for projected metre DEM GeoTIFFs."
kind: package-bundle
---

# GIS Terrain Derivatives

English | [中文](README.zh.md)

## Summary

Strict GDAL slope and aspect derivatives for projected metre DEM GeoTIFFs.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`terrain.derive` creates one Float32 slope or aspect GeoTIFF with GDAL Horn. Pass the workspace-relative `dem`, `operation` (`slope` or `aspect`), a new `output` path, and `vertical_unit_to_metre: 1`.

With the job registry and Session projections enabled, mounting the tool on an existing Agent checks its Session for interrupted terrain jobs. Each missing job appears once as a failed recovery entry. Recovery leaves the DEM and outputs untouched.

Use a self-contained, single-band DEM with stored metre elevations and a north-up, square-cell projected metre grid. GeoTIFF CRS keys must declare an EPSG definition or match one EPSG definition exactly. The output preserves the grid and CRS. Slope is in degrees. Aspect is the downslope direction measured clockwise from grid north. At flat cells, raster edges or neighborhoods containing NoData, the result is NoData as applicable. The GeoTIFF NoData value is -9999.

Enable the disabled-by-default bundle with system GDAL/NumPy Python, a measured GDAL version, authorized workspace roots and resource limits. The worker uses Linux and libseccomp. The native receipt links the input and output SHA-256 and reports the grid, angular units and readback checks.

Confirm metre units before deriving angles. Mask normalization and readback use tiles with a one-cell QC halo. The Horn check uses GDAL’s Float32 gradient precision and compares aspect by angular distance across north. Allow temporary disk for the Float64 grid. The deployment sets byte and cell limits independently.

Optional `horizontal_crs` and `vertical_datum` assertions check the grid CRS and any embedded datum. The worker recomputes angles and the valid mask from Horn neighbourhoods and checks the reopened GeoTIFF. The `gis.receipt.v2` facts bind to its SHA-256.

## Dev Note

None.

## Model Experience

### `terrain.derive` receipt

#### What the model sees

A successful `terrain.derive` call returns input and output hashes, grid, angular units and readback checks. Native tool failures retain the refusal code used by the workbench to guide corrections or stop for review.

#### Token effect

Enabling the tool adds a fixed schema. Each call adds a JSON receipt or an error. Raster cells stay in the workspace.

#### KV Cache effect

The request prefix can be reused while the tool list stays fixed. Paths, hashes and checks vary in the appended result. Disabling the tool changes the prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
