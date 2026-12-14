---
description: Finite GeoTIFF pixel algebra and explicit mask reclassification with verified new-output receipts.
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-algebra

English | [中文](README.zh.md)

## Summary

This optional native bundle evaluates a small, typed raster expression language or applies explicit mask reclassification to already aligned GeoTIFF bands. Each call uses the shared host raster runtime for bounded inspection, snapshots, grid checks and publication, computes bounded blocks, and publishes a new image directory containing `image.tif` and `manifest.json`. The result reports the output grid, datatype, NoData value, pixel counts, and hashes. It does not warp, resample, infer scientific meaning, or certify mask truth.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The [bundle patch](cordis.patch.yml) is disabled by default and requires an administrator to enable it. The package requires the native tools service, the local subprocess provider and the shared raster runtime. Inputs must already be aligned and explicitly described by the request. Configure an absolute Python interpreter, canonical trusted roots, and finite file, cell, memory, temporary-storage, and timeout budgets. Cold workers require at least 1 GiB `memoryBytes` (a virtual-address-space limit, not an allocation or a guarantee for all GDAL builds); smaller budgets are rejected before GDAL import. On the tested Fedora GDAL 3.11.5 deployment, a 512 MiB address-space limit stalls native library loading even for a 4×4 GeoTIFF. A 1 GiB budget completes both native calls within the unchanged 10-second deadline. Larger deployment libraries may require a separately measured finite budget.

`raster.algebra` accepts one to eight unique input IDs and a UTF-8 expression of at most 1024 bytes, 128 AST nodes, and 32 levels. It permits only numeric input IDs and finite constants, unary `+`, `-`, and `!`, `+`, `-`, `*`, `/`, `%`, comparisons, boolean `&&`/`||`, `where(condition, trueValue, falseValue)`, `valid(inputId)`, and `nodata()` as a direct `where` branch. It rejects attributes, indexes, containers, arbitrary calls, Python execution nodes, unknown IDs, nonfinite constants, type mismatches, division by zero, nonfinite intermediates, output overflow, fractional integer output, and valid values that collide with NoData.

`raster.mask_reclass` requires disjoint, complete mask code sets for true, false, and unknown values. Only true cells are classified by finite nonoverlapping half-open ranges `[minInclusive,maxExclusive)`. False, unknown, invalid, and unmapped cells become output NoData. Output class codes and NoData must fit the selected integer datatype and remain distinct. NoData and nonfinite mask values are unknown, never false.

Inputs and outputs are workspace-relative paths under configured authorized roots. Absolute paths, URI/VSI forms, dot components, backslashes, symlinks, hard links, nonregular files, sidecar-backed ambiguity, path escape, input/output identity, and existing output directories are rejected. Publication uses a private staging directory and atomic no-replace creation; failed operations remove their own staging files and never overwrite an existing destination.

The backend checks exact CRS, dimensions, and affine transform equality, requires scalar north-up GeoTIFF bands, and rechecks source identity and content hashes after block processing. It reads and verifies every output block before publishing. Cancellation, deadlines, cell, file, memory, and temporary-storage budgets stop the operation without publishing a consumable result.

## Understand the implementation

The TypeScript plugin registers the two tools through an effect-owned ToolsService contribution and runs one isolated Python worker at a time. The worker uses the shared raster runtime for descriptor, snapshot, grid and publication primitives. The expression module parses Python syntax only as data into a closed internal representation and evaluates that representation directly with NumPy arrays; it never calls `eval` or `compile`.

Run package-local Python checks with `/usr/bin/python3.14 -B -m unittest discover -s packages/gis/raster-algebra/tests -p test_backend.py`. Tests use real GDAL GeoTIFFs, including a 4×4 oracle, a 256×256 multi-block raster, and the public GDAL `byte.tif` fixture with its local license and SHA records. Production bundle and native Loader/ToolsService/NativeToolExecutor checks require the task-owned host gate and existing dependency closure.

A package-local `pnpm pack` builds the runtime and its TypeScript declarations before creating the archive.

## Model Experience

The two tools return bounded receipts and output paths rather than pixel arrays. Descriptions state that inputs must already be aligned and that scientific suitability, mask truth, and content registration remain unverified. Results include stable tool identity, normalized parameters, input identities, output grid and datatype, NoData, hashes, counts, and limitations. No model-history or KV-cache behavior changes.

## Known Limitations and Deferred Work

Linux system GDAL and NumPy are required; Windows and scientific validation are unverified. Only scalar north-up GeoTIFF bands with CRS and affine transforms are supported. Reprojection, resampling, clipping, scale/offset conversion, palette/RGB/alpha, external mask ingestion, and unit conversion remain outside this package. Hostile same-UID changes after final hash verification and filesystem guarantees outside the supported local Linux filesystem require deployment review.
