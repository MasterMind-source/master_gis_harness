---
description: "Compute signed two-date NDVI differences on a declared grid and comparison mask."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-change

English | [中文](README.zh.md)

## Summary

Compute signed two-date NDVI differences on a declared grid and comparison mask.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

For spectral transitions pass only `composite`. Supply the approved earlier and later red/NIR GeoTIFFs, first-grid mask and declaration `{"red":1,"nir":2,"resampling":"nearest"}` in `inputs`. Set `options.threshold` to one number in [-1, 1] and use a new `runs/*.tif` as `output`. The four bands store both NDVIs on the earlier grid, their signed difference and transition code (twice the earlier high flag plus the later flag). High includes equality. The card gives projected square metres and hectares by cell, row and column of the matrix.

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle with a writable Session workspace. Each configured pair approves two single-band NDVI GeoTIFFs, a Byte comparison mask, and a `gis-harness/two-date-ndvi-input@1.0` JSON declaration by workspace-relative path and SHA-256. Raster paths can be under `assets/`, `data/` or `runs/`. Declarations live under `assets/` or `data/`. The declaration binds both dates, asset hashes, the NDVI definition and source, and mask source history.

Call `raster.change_detect` with `before`, `after`, `mask`, `negative_threshold`, `positive_threshold`, and a new `output` directory under `runs/`. Supply a negative and positive threshold within [-2, 2]. Use physical NDVI Float32 with unit `1` and identity scaling, and mask values 1 for include, 0 for exclude, and 255 for unknown. The three classic GeoTIFFs must share a north-up projected metre grid, dimensions and pixel registration. Limits are 2048 pixels per axis and 24 MiB per input raster.

`delta.tif` stores after minus before as Float32. Only mask state 1 with two valid NDVI observations contributes. Other cells contain NaN. `change-class.tif` uses code 1 below the lower threshold, 2 from the lower threshold inclusive to the upper threshold exclusive, and 3 at or above the upper threshold. Thresholds compare against the stored Float32 difference. Code 0 is excluded or invalid, and code 255 preserves unknown mask state. Counts distinguish the reasons for exclusion. The receipt records projected grid area, exact inputs, results, threshold rules and their verification status.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. A grid mismatch, unknown mask code, or empty comparison domain fails before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

The native result and receipt report the valid-cell count and range measured from the reopened delta raster. The class raster is checked against the same valid-cell domain. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

Use a workspace-relative path, a full `gis_format_decode` receipt, or a compact GeoTIFF reference in `before`, `after` and `mask`. A compact reference carries `artifact_kind: "geotiff"` and one `path`/`sha256` pair, either directly or in `files[0]`. The recipe verifies the file digest before using it and records the verified reference and decoder metadata in `decodedSources`. Existing data approvals and scientific input requirements apply. Deployment config can set `memoryTierGiB` to 1, 2 or 4 and `stagingBytes` to a positive integer for the sandbox runner.

For a custom change detector, call `gis_extension_run_operator` with `capability_tag: "rs.change"` to select a unique approved operator. When choosing an approved `extension_id` for this tag, omit `capability_tag`. Pass `snapshot_id` to pin the version, map the decoded artifact paths to aliases in `inputs`, and supply algorithm settings in `params`.

## Dev Note

None.

## Model Experience

### Two-date NDVI differences

#### What the model sees

`raster.change_detect` returns threshold class counts, the valid comparison domain, signed extrema, and references to the rasters and receipt.

#### Token effect

Registration adds a fixed tool declaration. The summary is bounded. Pixel arrays stay in the GeoTIFFs.

#### KV Cache effect

Tool results append to Session history. The isolated worker processes local files.

## Known Limitations and Deferred Work

- The release covers signed differences and three caller-threshold classes. Six-level classification, patch extraction, reprojection, categorical transitions and independent land-cover truth require separate work. Grid consistency and declared mask source history support exploratory comparisons. Content alignment and science remain unverified.
