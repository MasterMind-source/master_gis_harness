---
description: "Bracket snow-cover retreat from approved daily IMS classifications."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-cryosphere

English | [中文](README.zh.md)

## Summary

Bracket snow-cover retreat from approved daily IMS classifications.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile specifies the grid ID, dimensions and origin on the supported IMS projection. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the Linux x86-64 bundle with `workspaceRoot` and one or more approved `inputs`. Each approval binds a `declaration` and an ordered `rasters` list to exact `assets/` paths and SHA-256 values. The native DSH plugin runs GDAL 3.11.5, PROJ 9.6.2 and CPython 3.14.5 locally with the pinned PROJ database and the network disabled.

Declare `gis-harness/ims-snow-retreat-input@1.0`, dataset `G02156`, `productVersion` `1.3`, `gridId` `USNIC_IMS_4KM_GIS_V1_3` and `dateBasis` `IMS_PRODUCT_DATE`. Set `windowStart` and `windowEnd` to inclusive ISO dates covering up to 16 days. Set `sourceKind` to `NOAA_NSIDC_IMS`, `license` to `US_PUBLIC_DOMAIN` and provide `attribution`. Each `rasters` entry contains its `date`, `path`, `sha256` and official NOAA@NSIDC GIS GeoTIFF download URL as `source`. Retain the published `imsYYYYDDD_4km_GIS_v1.3.tif.gz` name. Local controls use `CONTROL`, `CC0-1.0` and `urn:gis-harness:ims-control:` sources. The worker verifies the published 6144 × 6144 pixel-area grid, georeference, IMS document date, and unscaled byte classes.

Call `cryosphere.ims.snow_retreat` with the approved `input`, zero-based `row` and `column` from the upper-left corner, `minClearDays` from 2 to 7, and a new `runs/<name>` `output` directory. The earliest sequence of consecutive snow-free land days confirms the first in-window retreat. `BRACKETED` means the sequence immediately follows a known snow day. `GAP_BOUNDED` retains an earlier snow date with intervening unconfirmed days. The interval starts after the last observed snow day and includes the first confirmed run's start. `LEFT_CENSORED` denotes a clear run with no preceding snow observation. `UNCONFIRMED` denotes land observations without the required run, and `UNAVAILABLE` denotes no land observations. Water, sea or lake ice, outside-coverage codes and days without a source retain separate states and interrupt a clear run.

The tool publishes per-day raw codes and classifications, a fixed-size summary and a versioned receipt. The summary counts any later snow-covered days after confirmation. Dates are IMS product-date labels. The receipt includes the full grid CRS and content hashes. Coordinates are the selected grid cell's center in projected metres.

## Dev Note

None.

## Model Experience

### IMS snow-cover retreat

#### What the model sees

`cryosphere.ims.snow_retreat` returns a bounded product-day bracket, coverage counts, cell identity and receipt references.

#### Token effect

The declared window and daily class list remain in local files, and the tool returns a fixed-size summary.

#### KV Cache effect

The request and summary enter Session history. Raw rasters and per-day evidence stay in the workspace.

## Known Limitations and Deferred Work

- Classifications describe one published IMS cell at nominal 4 km resolution. Snow-depth accuracy, fractional cover, snowline geometry, seasonal permanence, glacier retreat and freeze-thaw interpretation require separate validation.
