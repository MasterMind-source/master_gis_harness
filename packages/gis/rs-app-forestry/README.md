---
description: "Summarize canopy heights and derive a threshold mask from one NEON window."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-forestry

English | [中文](README.zh.md)

## Summary

Summarize canopy heights and derive a threshold mask from one NEON window.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

Use `minThresholdCm` and `maxThresholdCm` to bound the caller’s canopy threshold. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each entry binds a declaration and its TIFF by `assets/` path and SHA-256. The `gis-harness/neon-chm-input@1.0` declaration records NEON product `DP3.30015.001`, domain, site, campaign, year, northern WGS84 UTM EPSG code, and the tile's lower-left easting and northing. It also records source, attribution, license, height unit `metre`, height reference `ABOVE_LOCAL_GROUND`, and the matching raster path and hash. Use NEON's `NEON_<domain>_<site>_DP3_<easting>_<northing>_CHM.tif` naming.

Call `forestry.neon.canopy_structure` with the declaration `input`, zero-based source `column` and `row`, native pixel `width` and `height`, inclusive `thresholdCm` from 200 to 10,000, and a new `runs/<name>` output. This variant accepts 1,000 × 1,000 tiles on a north-up 1 metre WGS84 UTM north grid with one unscaled Float64 band, NoData −9999, and finite valid heights between 0 and 150 metres. There is no resampling. Zero is a valid height and an all-NoData window fails before publication.

The results give the below-threshold and at-or-above counts, NoData count, fraction of valid heights at or above the threshold, and minimum, mean, maximum, and nearest-rank P50 and P95 over all valid heights. The output `canopy-mask.tif` uses 0 below threshold, 1 at or above threshold, and 255 for source NoData. The versioned receipt records source history, original window, hashes, and readback. The worker runs without network access with CPython 3.14, GDAL 3.11.5, PROJ 9.6.2, and NumPy 2.3.5. The input limit for classic GeoTIFF or BigTIFF is 16 MiB.

## Dev Note

None.

## Model Experience

### Canopy-height structure

#### What the model sees

`forestry.neon.canopy_structure` returns bounded height statistics, threshold counts, valid pixel fractions, and paths to the mask and receipt.

#### Token effect

One declaration and a fixed-size summary cover any supported pixel window.

#### KV Cache effect

The arguments and summary enter Session history. Source height samples and the derived mask remain in local files.

## Known Limitations and Deferred Work

- Threshold occupancy describes the published height raster. Field canopy closure, stand inventory, crown delineation, disturbance and field calibration remain outside the validated scope. Science status remains `UNVERIFIED`.
