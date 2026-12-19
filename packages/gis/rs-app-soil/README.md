---
description: "Aggregate SoilGrids mean soil organic-carbon concentrations over the top 30 cm."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-soil

English | [中文](README.zh.md)

## Summary

Aggregate SoilGrids mean soil organic-carbon concentrations over the top 30 cm.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile specifies three contiguous input depths and their weights across the full 0–30 cm interval. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and an `inputs` list. Each approval binds a declaration and its three ordered layer files to exact `assets/` paths and SHA-256 hashes. The declaration uses `gis-harness/soilgrids-soc-input@1.0`, with product `SOILGRIDS250M_2_0_0`, property `soc`, statistic `mean`, inputUnit `dg/kg`, license `CC-BY-4.0`, attribution, official tile identifier, grid origin and dimensions, and each layer's depth, source, path and hash. The approved path for each tile ends in its own `soc_<depth>cm_mean/<tile>.tif` directory and filename.

Call `soil.soilgrids.soc_depth_mean` with the declaration `input`, zero-based `column` and `row`, pixel `width` and `height` up to 450, and an unused `runs/<name>` output. The variant reads one signed Int16 mean band from each of the 0–5, 5–15 and 15–30 cm layers. All three must match the declared north-up native SoilGrids grid and CRS, with 250 metre pixels and NoData −32768. The worker preserves the source WKT and performs no resampling. Each approved layer file is limited to 4 MiB.

The estimator weights layer predictions by thickness in the ratio 5:10:15, converts dg/kg to g/kg, and writes the result as Float32. An incomplete pixel becomes output NoData −9999. Coverage counts record how many pixels have zero, one, two or three valid layers, in that order. The versioned receipt records the input and output hashes, grid, method, and readback. The pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 worker runs locally without network access.

## Dev Note

None.

## Model Experience

### Depth-weighted soil organic carbon

#### What the model sees

`soil.soilgrids.soc_depth_mean` returns the modeled concentration range and mean, depth support counts and paths to the derived raster and receipt.

#### Token effect

One tool declaration and a fixed summary cover any accepted pixel window.

#### KV Cache effect

The arguments and summary enter Session history. Layer samples and the derived raster remain in local files.

## Known Limitations and Deferred Work

- The result represents the thickness-weighted concentration of modeled layers. Carbon stock, soil-mass weighting, aggregated uncertainty and independent soil-sample accuracy are outside the evaluated scope. The raster retains the product's regional support and scientific status `UNVERIFIED`.
