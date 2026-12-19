---
description: "Apply a declared NDVI threshold to produce an exploratory vegetation proxy."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-vegetation

English | [中文](README.zh.md)

## Summary

Apply a declared NDVI threshold to produce an exploratory vegetation proxy.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

Use `minThreshold` and `maxThreshold` to bound the caller’s NDVI cutoff. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Enable the optional Linux x64 bundle and configure a writable Session workspace. Each `inputs` item approves a `declaration`, `ndvi` and `quality` file by `assets/` path and SHA-256. Use a `gis-harness/vegetation-proxy-input@1.0` declaration with physical NDVI (`quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`), a whole-second UTC `acquired` timestamp, sensor, product, source, license, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Bind the NDVI file in `ndvi` and the QA file in `quality.raster` with `quality.source` and `quality.encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`.

Call `raster.forest_mask` with the approved declaration path in `input`, an explicit `threshold` in [-1, 1], its `threshold_basis` and a new `output` under `runs/`. Use self-contained single-band classic GeoTIFFs on the same north-up projected metre grid, with identical dimensions, affine transform and pixel registration. Provide physical Float32 NDVI with band unit `1` and identity scaling, and Byte QA values 0 excluded, 1 include, and 255 unknown. Bounds are 2,048 pixels per axis, 1,048,576 pixels in total and 12 MiB per raster.

Only QA 1 with finite, unmasked, non-NoData NDVI contributes. `forest-mask.tif` stores Byte 1 when the stored Float32 value is at or above the threshold, 0 when below it, and 255 NoData for unassessed cells. The summary accounts separately for excluded QA, unknown QA and invalid NDVI. `fractionOfEvaluated` divides threshold hits by eligible pixels. `receipt.json` uses `gis-harness/vegetation-proxy-receipt@1.0` and records the declaration, parameters, hashes, and readback.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approvals, grid or mask mismatches, and an empty eligible domain fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

## Dev Note

None.

## Model Experience

### Vegetation threshold proxy

#### What the model sees

`raster.forest_mask` returns threshold counts, reasons for unassessed cells, and links to the mask and receipt. `scienceStatus` is `EXPLORATORY_ONLY`.

#### Token effect

Registration adds one fixed tool declaration and results contain a bounded summary. Pixels stay in the GeoTIFF.

#### KV Cache effect

The summary appends to Session history. Raster data stays in the isolated operation.

## Known Limitations and Deferred Work

- The mask is an exploratory vegetation proxy. Field validation, forest classification, vegetation cover estimation, LAI, biomass, seasonal monitoring, and measured alignment are outside this release.
