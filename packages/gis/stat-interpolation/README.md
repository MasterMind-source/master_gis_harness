---
description: "Exploratory point-observation interpolation with bounded GDAL IDW."
kind: package-bundle
---

# GIS point-observation interpolation

English | [中文](README.zh.md)

## Summary

Exploratory point-observation interpolation with bounded GDAL IDW.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`spatial.interpolate` is the only Tool owned by this package. It runs the fixed `gdal_grid:invdistnn` IDW algorithm on a named 2-D GeoPackage point layer and writes a new Session-relative output directory with `prediction.tif`, `summary.json`, `validation.json`, and `run-manifest.json`. The result is exploratory, not a scientific, regulatory, or business certification.

Configure `python`, canonical `trustedRoots`, and finite `maxFileBytes`, `maxSamples`, `maxCells`, `maxHullChecks`, `maxOutputBytes`, `memoryBytes`, and `timeoutMs` values on the native plugin entry. GDAL 3.11+, NumPy Python bindings, GEOS, libseccomp, and Linux `renameat2(RENAME_NOREPLACE)` are required. Enable the disabled Cordis bundle entry with the deployment's existing profile and Session sandbox policy; this package adds no Plugin registry or execution service.

For a single-layer GeoParquet input, use its filename stem as the layer name and deploy GDAL with the Parquet driver. Pass a Session-relative path, a complete `gis_format_decode` receipt or a compact `geoparquet` reference with one file SHA-256. The output and manifest record verified references in `decodedSources`. Configure optional `memoryTierGiB` (1, 2 or 4) and `stagingBytes` on the plugin. For an approved kriging extension, call `gis_extension_run_operator` with an advertised capability tag such as `stat.interpolation`.

A request declares the input path, exact stored layer and numeric field, matching projected EPSG CRS, value unit, observation support, extent, cell size, duplicate and missing policies, extrapolation rule, IDW power/neighborhood, and spatial-block CV folds, block size, and seed. XY CRS axes must use metres or feet. Values, extents, cell sizes, and search radii are not converted or reprojected. Grid extents must divide exactly into north-up square pixels. Exact duplicate coordinates are rejected; missing values are rejected unless `missingPolicy=exclude` is explicit and every excluded count is recorded. Unsupported algorithm parameters, methods, masks, and extrapolation choices are refused.

Predictions are restricted to pixel centres inside the point convex hull. The output records input and output SHA-256 hashes, CRS/units, GDAL backend/version, algorithm settings, sample counts, grid transform, mask counts, and deterministic block-fold bias, MAE, RMSE, and coverage. CV is computed on held-out points; points outside a fold's training convex hull or search radius reduce coverage and remain in the denominator. A small error or high coverage does not establish scientific validity.

After checking `validation.json`, the receipt binds `metricFacts` for pooled RMSE, MAE and bias to its SHA-256. To compare with kriging, use the same observations, `crs`, `valueField`, `observationSupport`, `valueUnit` and `validation` in `observations.json`. Add `origin` to `validation` using the first two extent coordinates. Dataset and split hashes cover the sorted observations, block settings and sites actually scored in each fold. Without validation, kriging reports only the mean prediction for its target set as a comparison metric.

The worker snapshots inputs through `workspaceFiles`, uses a fixed-argument managed subprocess with network denial and time/resource limits, validates GDAL output by readback, and publishes the complete output directory atomically without replacement. Cancellation and timeout wait for child exit. A failed or unknown process outcome is not permission to overwrite an output; inspect the Session directory and manifest before retrying.

The worker limits each output file to the smaller of 128 MiB and the inherited hard file size limit. A sandbox may impose a lower limit.

A package-local `pnpm pack` builds the runtime and its TypeScript declarations before creating the archive.

The deployment admits at most 8,192 observations. The tool still rejects repeated XY. For a separately authorized preprocessing step, call `prepare_sites` from `scripts/prepare_sites.py` on records carrying XY, value, CRS, unit, time and support. Verify the source declarations first. Explicit `duplicate_policy="mean"` groups exact XY only after the missing policy is applied. Preserve the group counts, population deviations and hashes of the source and derived layer. Submit only the unique sites to IDW and recheck training geometry and coverage.

## Dev Note

None.

## Verified readback

The GeoTIFF readback checks pixel values, NoData, CRS and units. A bounded independent IDW calculation checks unambiguous sampled cell centres. The Session receipt reports valid and NoData counts bound to prediction.tif. Spatial block validation remains available in validation.json. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Request context and condition

#### What the model sees

The model sees one `spatial.interpolate` Tool and receives an exploratory receipt linking to the prediction and three source and validation files.

#### Token effect

The receipt exposes pooled errors in `cv.metrics` and 3–20 fold summaries in `cv.per_fold`. Each group reports predicted and unpredicted counts, test count and coverage. Bias (prediction minus observation), MAE and RMSE use only predicted holdouts in `cv.unit`. Folds with no predictions report null errors. Grid support uses `validCells` and `totalCells`. Raster pixels and block assignments stay in the workspace.

#### KV Cache effect

The package does not modify system-prompt context.

## Known Limitations and Deferred Work

- **Exploratory scientific scope** — trend, anisotropy, kriging, automatic model selection, measurement uncertainty, barriers, masks, and domain discontinuities are unsupported. Block CV cannot prove independence because the spatial correlation length is unknown.
- **Local native dependency** — the package does not install GDAL or substitute a different backend; deployments must verify GDAL build, linked drivers, Python ABI, and licensing.
