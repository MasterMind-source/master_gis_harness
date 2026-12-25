---
description: "Measure local raster range, condition elevation, or derive flow accumulation, slope, aspect and hillshade with WhiteboxTools Open Core."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-whitebox

English | [中文](README.zh.md)

## Summary

Measure local raster range, condition elevation, or derive flow accumulation, slope, aspect and hillshade with WhiteboxTools Open Core.

## Table of Contents

- [Usage](#usage)
- [Choose a recipe](#choose-a-recipe)
- [Configure and run](#configure-and-run)
- [Read the output](#read-the-output)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin registers `gis_ext_whitebox.run` for `RangeFilter`. It measures the difference between maximum and minimum raster values in each rectangular window. The tested runtime combines the conda-forge WhiteboxTools Open Core 2.4.0 build `py314h7e8cd81_4` with Fedora 43 x86-64 and GDAL 3.11.5. It uses native DSH Session, sandbox policy and subprocess services.

## Choose a recipe

Select `BreachDepressionsLeastCost`, `FillDepressions`, `D8FlowAccumulation`, `Slope`, `Aspect` or `Hillshade` through `recipe`. Keep the existing request fields and supply bounded recipe options in `params`. The operator-approved Open Core binary provides these tools.

See the [recipe definitions](src/recipes.json) for parameter names, bounds and defaults. For a builtin recipe, an omitted `assetSnapshotDigest` selects the packaged family. If you supply the digest, it must match that family.

For an installed [Recipe pack](../asset-registry/README.md), set `assetRegistryRoot` to the canonical registry directory. Supply the pack ID in `recipePack`, the manifest filename stem in `recipe`, and the exact `assetSnapshotDigest`. The pack may narrow the builtin parameter bounds and set defaults for an approved operation. The host and worker verify the same snapshot before execution, and the receipt records the selected algorithm and digest.

## Configure and run

Set `backendBinary` to the canonical path of the approved CLI outside the Session workspace and set `backendSha256` to its digest. Registration verifies the binary identity, Open Core version and exact `RangeFilter` parameter metadata. The isolated tool runs with one worker thread.

Set `workspaceRoot` to the writable Session workspace and create its real `runs` directory. Register the input in `datasets` with its Session-relative `path`, SHA-256 and `source` attribution. Pass `toolName=RangeFilter`, `nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`, the registered `input`, `filterX` and `filterY` each set to 3 or 5, and a fresh `outputDir`.

The input profile covers single-band Float32 GeoTIFF on a north-up square EPSG:26918 grid, with finite observations within ±10,000,000. An optional finite NoData value is supported. The band may declare metres or omit its value unit. A nonempty source is required.

## Read the output

The adapter keeps a range value only where the full window is valid and in bounds. The output uses Float32 and NoData `-16777216`, on the input raster's grid and CRS. It preserves the declared band unit. The GeoTIFF and version 1 JSON receipt are published atomically after readback. The receipt describes the original, backend, grid, window, mask, bounds, hashes and QC.

Each invocation uses a fresh network-disabled sandbox. The default input cap is 8 MiB, with at most 262,144 cells and one simultaneous call. The wall-time deadline defaults to 25 seconds. The worker has 1 GiB of address space and 128 MiB of temporary storage, with a single host-visible output file capped at 8 MiB.

## Dev Note

None.

## Model Experience

### Rectangular range

#### What the model sees

`gis_ext_whitebox.run` — The output grid, window, NoData policy, valid cell counts, QC status and artifact references.

#### Token effect

The tool returns a fixed-size summary. It saves raster data and the receipt as files.

#### KV Cache effect

The schema joins the enabled request tools. Result summaries enter normal tool history.

## Known Limitations and Deferred Work

- Additional WhiteboxTools algorithms, backend builds, CRS profiles, data types and platforms require independent verification. Scientific and business validation remain `UNVERIFIED`. Use `DSH_GIS_WHITEBOX_BACKEND_READY=1` and `GIS_WHITEBOX_RUNTIME` pointing to the verified deployment directory for the keyless SDK replay. [SDK replay](../../../snapshots/sdk/gis-ext-whitebox/snapshot.yml)
