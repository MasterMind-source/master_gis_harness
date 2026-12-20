---
description: "Evaluate GeoTIFF expressions and classify aligned pixels with explicit input validity and masks."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-algebra

English | [中文](README.zh.md)

## Summary

Evaluate pixel expressions and classify values on aligned GeoTIFF bands. Each expression or classification publishes a new directory with `image.tif` and a verified `manifest.json`. You supply the grid, missing values, domain and scientific criteria.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

For MCDA, pass only `composite` to `raster.algebra`. Supply aligned single-band metre GeoTIFFs in `inputs`, a new `.tif` in `output` and parallel positive `weights` and boolean `costs` in `options`. At least two nonconstant criteria are required. The worker normalizes each range on jointly valid cells, reverses costs and divides by total weight. The card reports the score range and mean.

The [bundle patch](cordis.patch.yml) is disabled by default. Enable it with native tools, local subprocesses and the shared raster runtime. Set absolute `python`, canonical `trustedRoots`, `maxFileBytes`, `maxCells`, `memoryBytes`, `maxTempBytes` and `timeoutMs`. Cold GDAL workers require at least 1 GiB of virtual address space. Each source counts all its bands against the cell limit. The combined selected bands and mask must also fit. Reserve temporary space for a snapshot per reference, even for repeated paths.

`raster.algebra` accepts one to eight unique input IDs and up to 1024 UTF-8 bytes, 128 AST nodes and 32 levels. Use finite numbers, input IDs, unary `+`, `-`, `!`, arithmetic `+ - * / %`, comparisons, `&&`, `||`, `valid(id)` and `where(condition, trueValue, falseValue)`. Use `nodata()` only as a direct branch. Division by zero and nonfinite arithmetic invalidate that result. Overflow at encoding, fractional integer output and valid values equal to output NoData reject the call.

Each input may declare `missingValues` as 1–256 distinct finite raw values. Exact matches supplement the band mask, NoData and nonfinite checks. Omit the field to use those checks alone. Supply scaling and thresholds in the expression.

Both `all_inputs_valid` and `explicit_mask` exclude cells with any invalid input. The former requires a null `explicitMask`, the latter a mask. Choose `per_input_validity` to inspect each band independently across the grid with a null mask or only inside an explicit mask. For example, `where(valid(a) && valid(b), 1, 2)` assigns 2 to missing samples. Reading a missing value directly still yields an unknown value. False and unknown mask cells always become output NoData. The receipt counts invalid input cells across the whole grid, independently of mask and output counts.

`raster.mask_reclass` assigns integer classes to nonoverlapping half-open ranges `[minInclusive,maxExclusive)` on true mask cells. Invalid and unmapped samples become NoData. Both tools require disjoint, exhaustive true, false and unknown code lists for a supplied mask. Mask NoData and nonfinite values are unknown.

Use Session-relative paths within authorized roots. Absolute paths, URI/VSI forms, dot components, backslashes, links, nonregular files, ambiguous sidecars and existing destinations are rejected. Publication atomically creates a directory in an existing parent. If interrupted or publication is uncertain, inspect the destination and manifest before retrying.

Each input or mask band’s `path` may receive a relative raster path, the complete `gis_format_decode` result, or a reference with `artifact_kind: "geotiff"` and `path` plus `sha256` (or a single `files[0]`). Publish the decoded raster with a `.tif` or `.tiff` extension. The worker checks the supplied digest against its source snapshot and records verified references and any supplied `source_metadata` in `decodedSources`. Wrong artifact kinds and digest mismatches fail the operation.

Optional `memoryTierGiB` selects 1, 2 or 4 GiB for sandbox admission within `memoryBytes`. Optional `stagingBytes` sets the sandbox scratch quota independently of application budgets.

<a id="understand-the-implementation"></a>

## Understand the implementation

Each tool registration owns its disposer. One isolated worker runs at a time. The worker snapshots inputs and checks CRS, dimensions and affine transforms. The closed interpreter parses expressions as data and computes bounded NumPy blocks without executing Python expressions. The worker verifies all output pixels and source hashes before publication.

Run `/usr/bin/python3.14 -B -m unittest discover -s packages/gis/raster-algebra/tests -p test_backend.py` for GDAL tests including the licensed public fixture. Package-local `pnpm pack` builds the worker bundle and declarations. The [isolated host test](tests/host.mjs) runs beside an unpacked package with the host services installed. It reads `GIS_OVERLAYS` and `GIS_SCENES` directories and optionally copies verified results to `GIS_RESULTS`.

<a id="model-experience"></a>

## Dev Note

None.

## Workflow execution

The native algebra and mask-reclassification workers request one CPU thread and a GDAL cache of at most 16 MiB. Workflows declare the coordinate reference system and units for each raster binding.

## Model Experience

### Raster calculations and classification

#### What the model sees

The [tool schemas](tests/model-schema.json) describe expressions, masks and output options for `raster.algebra` and `raster.mask_reclass`. Successful calls return parameters, input identities, output grid, datatype, NoData, counts, hashes, paths and limitations. Scientific suitability remains unverified.

#### Token effect

The two schemas add fixed request text while visible. Each result adds a receipt bounded by the 512 KiB manifest limit. Pixel arrays stay on disk.

#### KV Cache effect

Receipts append to history. Changing tool visibility or schemas can invalidate a reusable prefix from the first affected token.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Linux GDAL and NumPy are required. Windows support is unverified.
- Inputs must be self-contained north-up scalar GeoTIFFs with matching data units and no nondefault scale or offset. Reprojection, resampling, palette and RGB interpretation, external sidecars and unit conversion are unsupported.
- Hashes cover the checked files at verification time. Later changes by another process under the same account require independent checks.
