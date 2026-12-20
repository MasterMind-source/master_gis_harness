---
description: "Compute local directional GLCM contrast on quality-filtered NDVI."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-spatial-features

English | [中文](README.zh.md)

## Summary

Compute local directional GLCM contrast on quality-filtered NDVI.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle and configure a writable Session workspace. Each `inputs` entry approves a `declaration`, `ndvi` and `quality` file by `assets/` path and SHA-256. Use a `gis-harness/ndvi-texture-input@1.0` declaration with `quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`, a whole-second UTC `acquired`, sensor, product, source, license, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Bind raster references in `ndvi` and `quality.raster` and report `quality.source` and `quality.encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`.

Call `raster.texture.glcm_contrast` with the approved declaration path as `input`, `direction` of `east` or `south`, and a new `output` under `runs/`. Inputs are self-contained single-band classic GeoTIFFs on the same north-up projected metre grid. Provide physical Float32 NDVI with band unit `1` and identity scale and offset. Byte quality 1 includes, 0 excludes, and 255 records unknown. Only quality 1 with finite, unmasked, non-NoData NDVI in [-1, 1] contributes. Each raster is limited to 12 MiB, 2,048 pixels per axis and 1,048,576 pixels.

Each complete 3×3 window contributes six one-pixel pairs. East advances a column and south advances a row. Eight fixed bins of width 0.25 span [-1, 1]. Exact interior edges enter the upper bin and +1 enters the final bin. Contrast is the mean squared difference of the pair's bin indices. `contrast.tif` is Float32 with unit `1`, range [0, 49], and NaN on the one-pixel border or when any of the nine observations is unavailable. The `gis-harness/ndvi-texture-receipt@1.0` receipt records the recipe, coverage, input and output hashes, and readback.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approval, mismatched grids and absence of a complete eligible window fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

The worker measures the finite-cell count, nonzero-cell count and contrast range from the reopened texture raster. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

## Dev Note

None.

## Model Experience

### Directional local texture

#### What the model sees

`raster.texture.glcm_contrast` returns the direction, method, contrast range, coverage and references to the GeoTIFF and receipt.

#### Token effect

Registration adds one fixed tool declaration and results contain a bounded summary. Texture pixels stay in the GeoTIFF.

#### KV Cache effect

Only the tool summary appends to Session history. Raster pixels stay in the isolated operation.

## Known Limitations and Deferred Work

- The release uses one window size, two axis directions, fixed quantization, and edge-aligned input grids. Other textures, rotation-invariant features, adaptive scales, classification and independent scientific validation remain open.
