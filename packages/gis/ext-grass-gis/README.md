---
description: "Filter an approved GeoTIFF or derive slope, aspect and flow accumulation on its grid with GRASS."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-grass-gis

English | [中文](README.zh.md)

## Summary

Filter an approved GeoTIFF or derive slope, aspect and flow accumulation on its grid with GRASS.

## Table of Contents

- [Usage](#usage)
- [Choose a recipe](#choose-a-recipe)
- [Set up a deployment](#set-up-a-deployment)
- [Run and read back a grid](#run-and-read-back-a-grid)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin exposes `gis_ext_grass_gis.run` for the fixed `r.neighbors` median recipe. The tested deployment uses Fedora 43 x86-64, GRASS 8.4.1 and GDAL 3.11.5. It uses native DSH Session, sandbox policy and subprocess services.

## Choose a recipe

Select `r.slope.aspect.slope`, `r.slope.aspect.aspect`, `r.watershed.accumulation` or `r.mapcalc-safe-preset` through `recipe`. The map algebra preset clamps negative values to zero. Keep the existing request fields for the input grid and destination. Set `recipeBackendHashes` to the approved hashes for any extra GRASS modules you enable, keyed by executable basename.

See the [recipe definitions](src/recipes.json) for parameter names, bounds and defaults. For a builtin recipe, an omitted `assetSnapshotDigest` selects the packaged family. If you supply the digest, it must match that family.

For an installed [Recipe pack](../asset-registry/README.md), set `assetRegistryRoot` to the canonical registry directory. Supply the pack ID in `recipePack`, the manifest filename stem in `recipe`, and the exact `assetSnapshotDigest`. The pack may narrow the builtin parameter bounds and set defaults for an approved operation. The host and worker verify the same snapshot before execution, and the receipt records the selected algorithm and digest.

## Set up a deployment

Set `workspaceRoot` to the writable Session workspace and create its real `runs` directory. Register each input in `datasets` with its relative `path`, SHA-256 and source attribution. Set `backendHashes` to the SHA-256 values for `grass` at `/usr/bin/grass` and the following modules under `/usr/lib64/grass84/bin`. The config keys `region`, `projection`, `environment`, `import`, `neighbors` and `export` identify `g.region`, `g.proj`, `g.gisenv`, `r.in.gdal`, `r.neighbors` and `r.out.gdal` respectively.

## Run and read back a grid

Pass `moduleId=r.neighbors`, the registered `input` path, the explicit `region` and a fresh `outputDir`. The region names EPSG:26918, west, south, east, north, rows and columns. It must match the input extent and grid exactly. Input is a single Float32 GeoTIFF band on a north-up square grid, with an optional finite NoData value. Source value units may be declared as metres or left unspecified.

The recipe calculates the median in an unweighted 3-by-3 square. It uses valid in-bounds neighbors at edges and ignores NoData. A cell gets NoData when its window contains no valid sample. The output retains the input grid, records the supplied value unit, and uses Float64 with NoData `-1e30`. The returned paths identify `filtered.tif` and version 1 `receipt.json`. The receipt includes the original and output hashes, grid, resource limits, process completion and engineering QC.

Each call uses one isolated temporary GRASS project and no network. Default input and cell limits are 8 MiB and 262,144 cells. The wall-time limit defaults to 25 seconds. The per-call workspace uses 128 MiB of tmpfs and the process address-space limit is 1 GiB. A new output directory is published atomically after readback.

## Dev Note

None.

## Model Experience

### Fixed focal median

#### What the model sees

`gis_ext_grass_gis.run` — The module, source grid, valid cell counts, QC status and references to the raster and receipt.

#### Token effect

The result contains a fixed-size summary. The raster and detailed evidence are stored as files.

#### KV Cache effect

The schema joins the enabled request tool set. Result summaries enter normal tool history.

## Known Limitations and Deferred Work

- The GeoTIFF and CRS profile applies to every recipe. Further GRASS modules, CRS profiles, remote execution and platforms require separate validation. The package uses system-installed GRASS and GDAL. Scientific and business validation remain `UNVERIFIED`. Set `DSH_GIS_GRASS_BACKEND_READY=1` on the pinned deployment to run the keyless SDK snapshot. [SDK replay](../../../snapshots/sdk/gis-ext-grass-gis/snapshot.yml)
