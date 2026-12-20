---
description: "Prepare reference-label GeoTIFFs from approved categorical rasters and declared class mappings."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-classification

English | [中文](README.zh.md)

## Summary

Prepare reference-label GeoTIFFs from approved categorical rasters and declared class mappings.

## Table of Contents

- [Usage](#usage)
- [Label agreement by region](#label-agreement-by-region)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle in a writable Session workspace. Each operator-approved asset binds a categorical GeoTIFF and a matching JSON declaration by relative `assets/` path and SHA-256.

Call `raster.reference_mask.prepare` with `inputRaster`, `sourceType: DECLARED_GEOTIFF_REFERENCE`, and a new `outputDir` under `runs/`. The approved `gis-harness/reference-label-input@1.0` declaration carries the raster path and hash, source, source time and version, license and attribution, explicit `sourceNoData`, and a versioned class schema. Its `classes` define output codes and labels. Its `classMap` maps source codes to those classes, and `unknownValues` lists source codes with no assigned class.

Use a self-contained classic GeoTIFF with one unscaled Byte, UInt16 or Int16 band on a declared north-up geographic degree or projected metre grid. Internal GDAL validity masks are supported. Each file is limited to 24 MiB, each axis to 2048 pixels, and each declaration to 16 KiB. Unmasked values must be mapped or explicitly unknown. A declared NoData value must match the raster.

`reference-mask.tif` preserves the grid and stores Byte codes 1–254 for mapped classes, 255 for unknown, and 0 for NoData or internally masked pixels. The receipt counts source NoData and masked pixels separately. `classes.json` carries output class meanings, the output raster SHA-256, and attribution for downstream consumers. The versioned receipt binds all inputs and published files.

Run with the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. Invalid or undeclared codes fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

## Label agreement by region

Configure optional `agreementCases` entries with a case ID, reference and candidate GeoTIFFs and their prepared-label declarations, and a separate region declaration. Approve each file by its `assets/` path and SHA-256. An agreement-only workspace can use an empty `assets` list. A relocated GeoTIFF retains the producer declaration's original `raster_ref`. Its contents must match the declared `raster_sha256`.

Call `raster.classification.agreement` with `caseRef` and a new `outputDir` under `runs/`. The paired inputs must share the same declared grid and class schema. Each must be a single-band Byte GeoTIFF with NoData 0 and reserved unknown code 255, with a `gis-harness/reference-label-raster@1.0` declaration. The `gis-harness/label-agreement-regions@1.0` document binds both raster hashes and supplies one to eight disjoint, zero-based pixel windows. Each window has an ID, column, row, width and height.

The matrices use reference rows and candidate columns. A pair containing NoData or an internal-mask exclusion contributes to `excludedNoData`. Among remaining pairs a 255 value contributes to `excludedUnknown`. Ratios use only paired classified pixels, with null for a zero denominator. `agreement.json` contains overall and per-window matrices and row and column class agreement. `receipt.json` binds the approved declarations and outputs. The evidence describes pixel label agreement within the specified windows. Training independence and scientific validity remain unverified.

## Dev Note

None.

## Workflow execution

The reference-mask and agreement workers request one CPU thread. Each published summary includes the path, byte length and SHA-256 of its checked primary output.

## Model Experience

### Declared reference labels

#### What the model sees

`raster.reference_mask.prepare` returns output references, class counts, missing-value counts, and the declared reference status. `raster.classification.agreement` returns paired, matching, different, and excluded counts by region, plus references to the matrices and receipt.

#### Token effect

Registration contributes a fixed tool declaration. Summaries grow with the number of declared classes. Pixel arrays stay in the GeoTIFF.

#### KV Cache effect

Tool summaries append to Session history. The worker processes local files without a model request.

## Known Limitations and Deferred Work

- Reference preparation supports `DECLARED_GEOTIFF_REFERENCE`. Historical ENVI and legacy source modes require separate compatibility work. Agreement reports describe the declared raster pairs and windows. Model training, independent spatial validation, accuracy estimates, and change attribution require separate evidence.
