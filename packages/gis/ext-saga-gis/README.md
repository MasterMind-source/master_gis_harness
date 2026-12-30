---
description: "Smooth, sharpen or derive terrain rasters from an approved GeoTIFF with SAGA."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-saga-gis

English | [中文](README.zh.md)

## Summary

Smooth, sharpen or derive terrain rasters from an approved GeoTIFF with SAGA.

## Table of Contents

- [Usage](#usage)
- [Choose a recipe](#choose-a-recipe)
- [Configure the runtime](#configure-the-runtime)
- [Smooth and read a GeoTIFF](#smooth-and-read-a-geotiff)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The `gis-oci-saga:v7` image contains only `grid_filter`. Slope and aspect return `BACKEND_UNAVAILABLE` without the approved terrain module. Check GRASS or GDAL support before proposing either alternative.

This optional Host plugin exposes `gis_ext_saga_gis.run` for SAGA Simple Filter, library `grid_filter`, tool 0. The tested runtime uses Debian SAGA `9.8.0+dfsg-1` amd64 artifacts on Fedora 43 x86-64 with GDAL 3.11.5. The plugin uses native DSH Session, sandbox policy and local subprocess services.

## Choose a recipe

Select `grid_filter:0:smooth_square`, `grid_filter:0:sharpen_circle`, `ta_morphometry:0:slope` or `ta_morphometry:0:aspect` through `recipe`. Keep the existing request fields and use `params` for recipe options. Terrain recipes require the approved `tools/libta_morphometry.so` in the deployment and its SHA-256 under `recipeBackendHashes.ta_morphometry`.

See the [recipe definitions](src/recipes.json) for parameter names, bounds and defaults. For a builtin recipe, an omitted `assetSnapshotDigest` selects the packaged family. If you supply the digest, it must match that family.

For an installed [Recipe pack](../asset-registry/README.md), set `assetRegistryRoot` to the canonical registry directory. Supply the pack ID in `recipePack`, the manifest filename stem in `recipe`, and the exact `assetSnapshotDigest`. The pack may narrow the builtin parameter bounds and set defaults for an approved operation. The host and worker verify the same snapshot before execution, and the receipt records the selected algorithm and digest.

## Configure the runtime

Set `backendRoot` to a canonical operator-managed directory outside the Session workspace. Supply the SHA-256 values in `backendHashes` for `binary` at `bin/saga_cmd`, `api` at `lib/libsaga_api.so.9` and `module` at `tools/libgrid_filter.so` under that directory. All three must be regular files. The host checks the version, the installed module's command usage and the GeoTIFF and SAGA drivers before registration. The standalone runtime comes from the platform deployment and the plugin archive carries the adapter. In `L1_OCI`, `gis-oci-saga:v7` runs the three files through a private loader after verifying the same hashes in the image.

Set `workspaceRoot` to the writable Session workspace and create its real `runs` directory. Register each approved input in `datasets` with its Session-relative `path`, SHA-256 and `source` attribution.

## Smooth and read a GeoTIFF

Use `algorithmId=grid_filter:0:smooth_circle`, `nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`, a registered `input`, `radiusCells` from 1 to 5 and a fresh `outputDir`. The input has one Float32 band, north-up square pixels, metre-based EPSG:26918 and finite observations within ±10,000,000. It may declare a finite NoData value. The source value unit can be metres or unspecified.

SAGA computes the unweighted circular arithmetic mean. The adapter keeps a cell only if every member of its circular window is valid and in bounds. Edge and incomplete windows are stored as NoData `-16777216`. The native intermediate keeps the planar grid. The GeoTIFF exporter restores the checked source CRS after verifying the SAGA grid. The Float32 GeoTIFF and version 1 receipt are published together after readback. The receipt records runtime hashes, source identity, radius, grid, output hash, QC and limits.

One network-disabled call runs at a time. Defaults allow 8 MiB, 262,144 cells and a 25-second deadline. The sandbox provides 128 MiB of temporary storage, a 1 GiB address-space limit and a single host-visible output file capped at 8 MiB.

## Dev Note

None.

## Model Experience

### Circular mean

#### What the model sees

`gis_ext_saga_gis.run` — The source grid, radius, policy, valid cell counts, QC status and artifact references.

#### Token effect

The response contains a fixed-size summary. Raster samples and the detailed receipt are stored as files.

#### KV Cache effect

The schema joins the enabled request tool set. Summaries enter normal tool history.

## Known Limitations and Deferred Work

- Other algorithms, CRS profiles, remote data and platforms require independent verification. The adapter requires the approved local CLI runtime. Scientific and business validation are `UNVERIFIED`. The keyless SDK replay uses `DSH_GIS_SAGA_BACKEND_READY=1` and passes the verified deployment directory as `GIS_SAGA_RUNTIME`. [SDK replay](../../../snapshots/sdk/gis-ext-saga-gis/snapshot.yml)
