---
description: "Locate a fixed-scale Landsat red-band template in an approved scene."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-detection

English | [中文](README.zh.md)

## Summary

Locate a fixed-scale Landsat red-band template in an approved scene.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle for a writable Session workspace. Each deployment `inputs` entry approves a `declaration`, `scene`, and `template` by their `assets/` paths and SHA-256 hashes. In a `gis-harness/landsat-template-input@1.0` declaration, give the scene and template references, `product_family` as `LANDSAT_C2_L2_SR`, `band` as `SR_B4`, `unit` as `DN`, and `radiometry` as `UNSCALED_SR_DN`. Record `sensor` as `LANDSAT_8_OLI` or `LANDSAT_9_OLI_2`, a whole-second UTC `acquired`, `product`, `source`, `license`, `template_origin`, `target_label`, `quality_source`, and `quality_encoding` as `255_INCLUDE_0_EXCLUDE_OR_UNKNOWN`. The declaration describes one source acquisition and a template in the same radiometric domain.

Both files must be self-contained classic GeoTIFFs with one unscaled UInt16 band, unit metadata `DN`, NoData 0, and internal 0/255 validity masks. Use the same projected metre CRS and pixel registration on north-up 30-metre grids. Template and scene origins can differ. Every template pixel and every pixel of an eligible search window must be unmasked and nonzero. The template must be nonconstant and measure 3 to 32 pixels on each axis.

Call `raster.detect_template` with the approved declaration path as `input` and an unused `output` under `runs/`. Set `maxMeanDifferenceDn` from 0 to 5000 and `overlapPercent` from 0 to 100. The search slides one pixel at a time. It compares the sum of absolute differences against the DN threshold multiplied by template area, inclusively. It ranks qualifying windows by ascending difference, then row and column, and drops each box whose intersection over union with any previously retained box exceeds the overlap threshold. Set overlap to 100 to keep all qualifying boxes within the result budget.

`detections.csv` contains run-local detection IDs, zero-based XY boxes in pixel-edge coordinates with exclusive maxima, and the integer sum of absolute DN differences. Divide that sum by template area for the mean DN difference. The scene affine transform maps box edges into easting and northing in metres. The `gis-harness/landsat-template-receipt@1.0` receipt binds the declaration, file hashes, grid, thresholds, counts and output readback. A valid search can return a header-only CSV. A search with no eligible window fails.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Bounds are 12 MiB per raster, 2,048 pixels per scene axis, 1,048,576 scene pixels, 128 million pixel comparisons, 8,192 qualifying windows and 1,024 retained boxes. Over-budget runs fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt if publication wins cancellation. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

The worker recomputes each retained score from the scene and template after reading the CSV. The host checks box bounds, rank order and overlap before publication. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

## Dev Note

None.

## Model Experience

### Landsat template matches

#### What the model sees

`raster.detect_template` returns coverage and match counts, coordinate metadata, and references to the boxes and receipt.

#### Token effect

Registration adds one fixed tool declaration. Each call returns a bounded summary. Boxes stay in the CSV.

#### KV Cache effect

The summary appends to Session history. Raster processing stays in the isolated local worker.

## Known Limitations and Deferred Work

- The score expresses fixed-scale DN similarity. Class probabilities, rotation, scale changes, instance masks, cross-tile suppression, and geographic accuracy against independent object annotations remain unverified.
