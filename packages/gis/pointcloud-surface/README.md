---
description: "Bounded DSM max-grid products from LAS/LAZ through PDAL."
kind: package-bundle
---

# `@deepseek-ai/dsh-gis-pointcloud-surface`

English | [中文](README.zh.md)

## Summary

Bounded DSM max-grid products from LAS/LAZ through PDAL.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The first delivery slice owns `pointcloud.surface` with one fixed operation: `dsm`. It runs PDAL 2.9.3 `writers.gdal` with `output_type=max`, `window_size=0`, an explicit grid, radius, projected metre CRS and GeoTIFF NoData value. It reads LAS/LAZ from the authorized Session workspace, publishes a new GeoTIFF without overwriting, and returns a read-back receipt with hashes and grid metadata.

DTM and CHM are intentionally not enabled in version 0.1.0. Scientific validity, canopy interpretation, ground classification quality and Windows support remain `UNVERIFIED`/`NOT_RUN`.

The bounds must span whole cells at the requested resolution. The worker checks the embedded projected metre CRS against the request. For LAS or LAZ without an embedded CRS, `crsEvidence` is `CALLER_DECLARED`. The worker checks the reopened grid, NoData and cell elevations against the source Z range. The elevation values retain the input vertical reference.

## Dev Note

The `gis.receipt.v2` result includes `verifiedFacts` and a deterministic `deliveryCard`. Read `extentWidthM` and `extentHeightM` for the published grid dimensions in metres. GDAL readback supplies the column count, row count and resolution.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `pointcloud.surface`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
