---
description: "Bounded GeoTIFF interval classification and connected-region labels for exploratory raster analysis."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-classification

English | [中文](README.zh.md)

## Summary

This package adds `raster.classify_regions` for one authorized GeoTIFF band. Interval mode applies explicit finite boundaries and positive output codes; region mode labels equal-valued 4- or 8-connected components with GDAL. Each successful call writes a new GeoTIFF and returns source/output hashes, pixel counts, grid metadata, and readback QC. Results are `EXPLORATORY_ONLY` and do not assign scientific or land-cover meaning.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Mount the function plugin through a Cordis row with an absolute Python interpreter and explicitly authorized canonical roots. The supplied interpreter must import GDAL 3.11-compatible `osgeo` bindings and NumPy. The package does not install or redistribute those components.

`maxCells` limits connected regions to at most 262,144 cells. Interval classification inherits that value unless you set `maxIntervalCells` separately. The output and temporary storage budgets also apply to larger inputs. `maxRegions` allows up to 10,000 regions. Receipts are limited to 512 KiB. Set `maxFileBytes` up to 256 MiB per input or output and `maxTempBytes` up to 512 MiB. The snapshot, intermediate files and staged output must fit the [runtime budgets](RUNTIME.md#budgets-and-semantics). Reduce the input extent or region count on `RESOURCE_LIMIT`.

Interval mode uses `[breaks[i], breaks[i+1])`, with the final interval closed on its upper endpoint. Values outside the range, source NoData, invalid mask cells, and nonfinite values become output NoData `0`. `breaks` must be finite and strictly increasing; `classes` must contain one unique positive Byte or UInt16 code per interval. Region mode requires empty interval arrays and `connectivity` `4` or `8`; it labels equal-valued valid cells and does not merge small regions.

The output path must be a new workspace-relative `.tif` or `.tiff` file whose parent already exists. Absolute paths, URI-like values, dot components, symlinks, hard links, external sidecars, source/output aliasing, and existing outputs are rejected. The worker uses fixed GDAL operations, bounded windows, a scrubbed environment, worker-process network syscall denial, cancellation, and an atomic no-replace publication.

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The TypeScript plugin owns the sole tool registration and lifecycle. A private Python worker snapshots the input through no-follow directory descriptors, uses GDAL Raster Reclassify on bounded tiles for interval mapping and GDAL Polygonize/Rasterize for region labels, then reopens the tiled output for grid, mask, value, count, hash, and input-stability QC. On `CANCELLED`, `TIMEOUT` or `TERMINATION_UNKNOWN`, inspect the destination before retrying.

</details>

-----

<a id="further-exploration"></a>

## Further Exploration

- `packages/gis/raster-classification/src/index.ts` defines the Tool contract and host configuration.
- `packages/gis/raster-classification/src/backend.py` defines the fixed GDAL adapter and publication checks.
- `packages/gis/raster-classification/tests/test_backend.py` provides independent scalar and connectivity oracles.

<a id="model-experience"></a>

## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package is disabled by default in `cordis.patch.yml`; activating it requires an explicit profile composition and host configuration.

</details>

## Workflow execution

The classification worker requests one CPU thread. The workflow declaration binds the output CRS and coordinate units to the source raster.

## Model Experience

### Raster classification

#### What the model sees

The model sees `raster.classify_regions` with two explicit modes. Results provide a new output path, hashes, counts, grid metadata, region counts, QC, and an exploratory limitation. The Tool does not accept expressions, arbitrary GDAL arguments, automatic breaks, small-region merge rules, URLs, or scientific labels.

#### Token effect

The tool definition has a fixed token cost. Receipt size grows with class and region counts and excludes pixel arrays.

#### KV Cache effect

Both modes share the same tool definition. Arguments and receipts change the context for subsequent calls.

## Known Limitations and Deferred Work

- <a id="known-limitations-and-deferred-work"></a>

Only north-up, non-rotated GeoTIFF grids with a declared CRS are supported. External masks and sidecars require explicit ingestion. Scale and offset metadata are rejected because thresholds apply to stored pixel values. The package does not implement Jenks, arbitrary reclassification expressions, warping, semantic region merging, scientific validation, or Windows runtime support. Complete third-party license closure and deployment compatibility remain administrator responsibilities.

<a id="dev-note"></a>
