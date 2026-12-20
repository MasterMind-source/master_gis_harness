---
description: "Segment quality-filtered NDVI into connected regions and report shared edges."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-segmentation

English | [中文](README.zh.md)

## Summary

Segment quality-filtered NDVI into connected regions and report shared edges.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle and configure a writable Session workspace. Each `inputs` entry approves a `declaration`, `ndvi` and `quality` file by `assets/` path and SHA-256. Use a `gis-harness/ndvi-region-input@1.0` declaration with `quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`, a whole-second UTC `acquired`, sensor, product, source, license, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Bind raster references in `ndvi` and `quality.raster` and give `quality.source` and `quality.encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`.

Call `raster.segment_regions` with the approved declaration path as `input`, `levels` of 4 or 8, and a new `output` under `runs/`. Supply self-contained single-band classic GeoTIFFs on the same north-up projected metre grid. NDVI uses physical Float32, unit `1` and identity scale and offset. Byte quality values 1, 0 and 255 represent included, excluded and unknown. Pixels require QA 1 and finite, unmasked, non-NoData NDVI in [-1, 1]. Bounds are 12 MiB per raster, 1,024 pixels per axis, 262,144 pixels and 32,768 objects.

Bins span [-1, 1] with equal widths. An interior edge enters the upper bin, and +1 enters the final bin. Each four-connected region within one bin receives a UInt32 label in `segments.tif`, ordered by its first pixel in row-major order. IDs are local to this result. NoData is 0. `objects.csv` records ID, zero-based bin, pixel count, and first pixel row and column. `adjacency.csv` records unique sorted ID pairs and their shared cell-edge counts. Diagonal contact and NoData supply no shared edges. The `gis-harness/ndvi-region-receipt@1.0` receipt records parameters, accounting, input and output hashes, and readback.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approvals, incompatible grids, empty eligible domains and over-budget results fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

The worker reconciles the object areas and shared-edge table with the reopened label raster before publishing the set. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

## Dev Note

None.

## Model Experience

### Connected NDVI regions

#### What the model sees

`raster.segment_regions` returns the coverage, object and adjacency counts and references to the label raster, tables and receipt.

#### Token effect

Registration adds one fixed declaration. The result is a bounded summary. Labels and tables stay in files.

#### KV Cache effect

The summary appends to Session history. The isolated backend reads local raster data.

## Known Limitations and Deferred Work

- Regions represent a quantized physical input on one grid. Object IDs are run-local. Multiband segmentation, scale optimization, semantic or instance labels, and field boundary validation remain open.
