---
description: "Harmonize ESA WorldCover codes and report mapped ellipsoidal area."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-landcover

English | [中文](README.zh.md)

## Summary

Harmonize ESA WorldCover codes and report mapped ellipsoidal area.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile maps the supported WorldCover source codes to a thematic legend. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Enable the optional Linux x86-64 bundle in a writable DSH Session. Deploy with its absolute `workspaceRoot` and one or more `inputs` entries binding a `declaration` and `raster` to exact `assets/` paths and SHA-256 hashes. The declaration uses `gis-harness/worldcover-input@1.0` with `product` set to `ESA_WORLDCOVER_2021_V200`, the `tile` identifier, `source`, `license` of `CC-BY-4.0`, `attribution`, and a matching `raster` path and SHA-256. Use the published `ESA_WorldCover_10m_2021_v200_<tile>_Map.tif` naming and product metadata.

Call `landcover.worldcover.harmonize` with `input`, zero-based `column` and `row`, pixel `width` and `height` up to 2,048, and an unused `runs/<name>` output. The worker reads the native EPSG:4326 pixel window from a 36,000 × 36,000 tile without resampling. It requires a single unscaled Byte band and NoData 0. Mixed NoData is preserved. An empty classified window, any unknown source class, a shifted grid, or mismatched product identity produces an error.

The versioned legend groups tree cover, shrubland, and mangroves as woody cover (1), and grassland with moss and lichen as grass, moss, and lichen (2). Target codes 3–8 retain cropland, built-up, bare or sparse vegetation, snow and ice, permanent water, and herbaceous wetland respectively. The summary and receipt keep the original code counts and mapped areas, including NoData. `mergedPixels` counts input pixels entering classes with multiple source codes. The output GeoTIFF includes the legend and source attribution.

Areas are in square metres on the WGS84 ellipsoid between source pixel meridians and parallels. The worker uses the row latitude and exact source longitude spacing. The receipt records area and count conservation, the native grid, input and output hashes, and the actual backend. The pinned Fedora runtime uses Bubblewrap, GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5. Files up to 128 MiB are processed locally without network access.

## Dev Note

None.

## Model Experience

### WorldCover class harmonization

#### What the model sees

`landcover.worldcover.harmonize` returns source and target class statistics, coordinates, and paths to the harmonized GeoTIFF and receipt.

#### Token effect

One fixed tool declaration and a bounded class summary cover any supported window size.

#### KV Cache effect

The native tool arguments and class summary enter Session history. Full-resolution pixels stay in the local raster.

## Known Limitations and Deferred Work

- The output measures the mapped labels in the chosen window. Reference-sample area correction, independent classification accuracy, minimum mapping units, other legend versions, and temporal change remain outside this validated scope.
