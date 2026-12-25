---
description: "Extract Sobel edges, apply bounded band math, or segment approved rasters with Orfeo ToolBox."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-otb

English | [中文](README.zh.md)

## Summary

Extract Sobel edges, apply bounded band math, or segment approved rasters with Orfeo ToolBox.

## Table of Contents

- [Usage](#usage)
- [Choose a recipe](#choose-a-recipe)
- [Configure and call](#configure-and-call)
- [Read the output](#read-the-output)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin registers `gis_ext_otb.run` for `EdgeExtraction` with the Sobel filter and channel 1. The verified deployment uses the upstream OTB 10.0.0 Linux RedHat build on Fedora 43 x86-64 with GDAL 3.11.5 for input checks and output readback. The plugin uses native DSH Session, subprocess, and sandbox services.

## Choose a recipe

Select `BandMath-clamp-negative`, `BandMath-scale` or `Segmentation-meanshift-raster` through `recipe`. Keep the existing request fields and use `params` for recipe options. To enable an additional application, register the SHA-256 of its application module and any additional libraries in `recipeBackendHashes`, keyed by paths relative to `backendRoot`.

See the [recipe definitions](src/recipes.json) for parameter names, bounds and defaults. For a builtin recipe, an omitted `assetSnapshotDigest` selects the packaged family. If you supply the digest, it must match that family.

For an installed [Recipe pack](../asset-registry/README.md), set `assetRegistryRoot` to the canonical registry directory. Supply the pack ID in `recipePack`, the manifest filename stem in `recipe`, and the exact `assetSnapshotDigest`. The pack may narrow the builtin parameter bounds and set defaults for an approved operation. The host and worker verify the same snapshot before execution, and the receipt records the selected algorithm and digest.

## Configure and call

Set `backendRoot` to the absolute, canonical path of the vetted runtime outside the writable Session workspace. Deploy the launcher, application, libraries and PROJ data with the relative names and SHA-256 digests in `lib/backend-files.json`. For Sobel alone, leave `recipeBackendHashes` unset or empty. The plugin checks the mounted files and the application's help before registration. It rechecks the mounted files on each call.

Create a writable `workspaceRoot` with a `runs` directory. Configure each approved input in `datasets` with its relative `path`, SHA-256, and `source`. Pass `applicationId=EdgeExtraction`, the registered `input`, a new `outputDir`, `memoryMb` of 32 or 64, and `nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`.

The input must be a single-band Float32 GeoTIFF on a north-up square EPSG:26918 grid. Accepts finite values within ±10,000,000, an optional finite NoData value, and a band unit of metres or an empty unit. The Sobel magnitude uses the 3×3 pixel kernel with no conversion by physical pixel size. Missing or out-of-grid cells mask the whole corresponding neighborhood. The Float32 output retains the grid, CRS and source band unit and uses NoData `-16777216`.

## Read the output

The plugin publishes `filtered.tif` and a version 1 receipt in the new directory after both pass readback. The receipt identifies input, backend, parameters, output hashes, processing budget, and measured OTB peak RSS.

Each call runs offline with one pipeline thread. Defaults are 8 MiB input, 262,144 pixels, 25 seconds wall time and one active operation. OS limits include 1 GiB of address space, 20 CPU seconds, 128 MiB of temporary storage, and 8 MiB per file. The OTB streaming RAM parameter is passed separately.

## Interaction details

### Sobel edges

#### Model-visible content

Grid, streaming budget, NoData policy, valid counts, QC status, receipt and artifact references.

#### Token impact

The tool returns a bounded summary. Raster data and the receipt are files.

#### KV-cache impact

The tool schema joins the enabled request tools, and the result summary joins ordinary tool-call history.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_otb.run`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Additional applications, platforms, input CRS and raster formats require independent verification. Scientific and business applicability are unverified. The keyless SDK replay uses `DSH_GIS_OTB_BACKEND_READY=1` and `GIS_OTB_RUNTIME` for the verified runtime. [SDK replay](../../../snapshots/sdk/gis-ext-otb/snapshot.yml)
