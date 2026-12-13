---
description: "Prepare reference-label GeoTIFFs from approved categorical rasters and declared class mappings."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-rs-classification

Enable the optional Linux x64 bundle in a writable Session workspace. Each operator-approved asset binds a categorical GeoTIFF and a matching JSON declaration by relative `assets/` path and SHA-256.

Call `raster.reference_mask.prepare` with `inputRaster`, `sourceType: DECLARED_GEOTIFF_REFERENCE`, and a new `outputDir` under `runs/`. The approved `gis-harness/reference-label-input@1.0` declaration carries the raster path and hash, source, source time and version, license and attribution, explicit `sourceNoData`, and a versioned class schema. Its `classes` define output codes and labels. Its `classMap` maps source codes to those classes, and `unknownValues` lists source codes with no assigned class.

Use a self-contained classic GeoTIFF with one unscaled Byte, UInt16 or Int16 band on a declared north-up geographic degree or projected metre grid. Internal GDAL validity masks are supported. Each file is limited to 24 MiB, each axis to 2048 pixels, and each declaration to 16 KiB. Unmasked values must be mapped or explicitly unknown. A declared NoData value must match the raster.

`reference-mask.tif` preserves the grid and stores Byte codes 1–254 for mapped classes, 255 for unknown, and 0 for NoData or internally masked pixels. The receipt counts source NoData and masked pixels separately. `classes.json` carries output class meanings, the output raster SHA-256, and attribution for downstream consumers. The versioned receipt binds all inputs and published files.

Run with the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. Invalid or undeclared codes fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

## Model Experience

### Declared reference labels

#### What the model sees

`raster.reference_mask.prepare` returns output references, class counts, missing-value counts, and the declared reference status.

#### Token effect

Registration contributes a fixed tool declaration. Summaries grow with the number of declared classes. Pixel arrays stay in the GeoTIFF.

#### KV Cache effect

Tool summaries append to Session history. The worker processes local files without a model request.

## Known Limitations and Deferred Work

The supported source mode is `DECLARED_GEOTIFF_REFERENCE`. Historical ENVI and legacy source modes require separate compatibility work. Model training, prediction, segmentation, resampling, and independent accuracy evaluation are outside the supported scope.
