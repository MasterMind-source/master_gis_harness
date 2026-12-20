---
description: "Fit ordinary least squares with HC3 covariance and validate Chl-a predictions against a GeoTIFF."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-stat-regression

English | [中文](README.zh.md)

## Summary

Fit a cross-sectional ordinary least squares model with an intercept and HC3 covariance. With GDAL, prepare Chl-a training observations and check a delivered prediction raster against independent samples. Fitting alone reports in-sample association.

## Table of Contents

- [Deployment and contract](#deployment-and-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Deployment and contract

For residual diagnostics pass only `composite` with one `assets/` JSON path in `inputs`, its `options.sha256` and a new `runs/*.json` in `output`. Supply a predictor matrix `x`, responses `y` and distinct planar `coordinates` in row order. The card gives R², RMSE, directed nearest-neighbour Moran’s I (first row wins ties), studentized Breusch–Pagan LM and HC3 standard errors with intercept first, rounded to 12 decimal places. Undefined diagnostics fail the call.

Enable the disabled bundle entry on Linux x86-64 with Bubblewrap and a local subprocess provider. Set `workspaceRoot` to the canonical writable Session directory with `assets/` and `runs/`. The Session cwd and sandbox workspace must both equal this directory. Set `timeoutMs` to an integer from 500 through 15000 (default 8000).

Set `runtimeRoot` to a separate canonical directory outside the workspace. Install the CPython 3.14.5 wheels in `lib/backend-requirements.txt` there with pip using `--require-hashes --only-binary=:all: --target /absolute/runtime`. Startup verifies distribution versions including statsmodels 0.14.5 and NumPy 2.3.5, both OpenBLAS hashes and an HC3 control. The worker searches this read-only mount before system packages. In `L1_OCI`, the worker loads and verifies dependencies in `/opt/venvs/stat-regression` inside `gis-oci-cpu:v7`.

The wheel-only runtime enables `spatial.regression.fit`. To enable both raster tools, also provision compatible GDAL Python bindings at `runtimeRoot/osgeo` and system GDAL libraries under `/usr` (tested with 3.11.5). Startup then requires the GTiff driver and both workspace directories. A failed probe prevents registration.

### Fit a registered design

Pass `model: ols_hc3`, a `data` file reference, `assumptions` with its evidence reference, `alpha` between zero and one, `multiple_testing: holm_all_parameters` and an unused `output_name`. Every file reference contains a workspace-relative `ref` below `assets/` and a lowercase hex `sha256`. The runner rejects symlinks, hard links and read-only Sessions. It snapshots the table and both receipts before fitting.

- `regression-data/1` carries `schema_id`, unique sample `ids`, numeric response `y`, rectangular predictor matrix `X`, `features`, `response_name`, `response_unit`, `sampling_unit`, `observation_window`, `missing_policy: reject` and `encoding_receipt`. Rows retain the input ID order. Provide 3–2,000 rows and 1–32 predictors, with more rows than fitted parameters. Each feature records `name`, `unit`, `source_field`, `encoding: numeric_identity`, empty `levels` and a null `reference_level`.
- `regression-encoding/1` carries `schema_id`, `status: completed`, the same `features`, `response_field` and `sources` with `id`, `source`, `license` and `sha256`.
- `regression-assumptions/1` carries `schema_id`, `status: completed`, a `basis` and a `declaration` matching the request’s `sampling`, `innovation`, `exogeneity` and `mean_specification`. Inference requires independent cross-sectional sampling, independent errors, asserted exogeneity and a predeclared linear mean. Unknown or incompatible inference assumptions leave coefficients and fitted values available with inferential fields null. Repeated or clustered sampling is rejected.

The fit, coefficients, fitted CSV, QC record and versioned manifest publish together under `runs/<output_name>/`. The manifest binds the input files, backend, call and output hashes. An existing result is protected by exclusive publication. The plug-in adds zero GIS package and service dependencies. The source table has a 2 MiB limit and each evidence file has a 64 KiB limit. The worker runs without network access, with one concurrent call, 1 GiB address space and 8 CPU seconds. The wall-clock limit defaults to 8 seconds. A cancellation received during successful publication reports `OUTPUT_COMMITTED` with the receipt reference.

### Prepare and validate Chl-a

Pass `samples` and an unused `output_name` to `spatial.regression.prepare_from_samples`. Supply a hash-pinned `raster-samples/1` training file in `assets/` with 3–2,000 distinct IDs, measured values and units, projected coordinates, source receipts and valid B3 > 0 and B4 ≥ 0. The adapter preserves row order and records the sampling file, raster and source table hashes. It publishes the three fit inputs and their manifest under `assets/<output_name>/`. Pass the returned `data` and `assumptions` directly to fit. All four assumptions are `unknown`.

For `spatial.regression.validate`, keep the training table and encoding available. Pass `manifest` with the fit receipt path `runs/<fit>/manifest.json` and its SHA-256, `samples` for distinct validation points on the same scene, `prediction` for the final single-band Float32 or Float64 GeoTIFF (.tif or .tiff, up to 128 MiB), and a fresh `output_name`. Both validation inputs are staged from `assets/`. The measured units, CRS and grid must agree.

The prediction also accepts an `assets/` path, a full `gis_format_decode` receipt, or a compact `geotiff` reference. For decoder references the runner verifies the SHA-256 and records `decodedSources` in the result and validation manifest. Optional plugin settings `memoryTierGiB` (1, 2 or 4) and `stagingBytes` bound sandbox resources. For approved spatial attribution or other regression extensions, call `gis_extension_run_operator` with an advertised tag such as `stat.regression`. The extension descriptor selects its offline image.

Each valid stored pixel must equal the intercept plus slope times the configured band ratio rounded once to the raster precision. NoData, misalignment or `PREDICTION_MISMATCH` prevents publication. Check the delivered file and coefficients before retrying. Metrics use stored pixels. `R2_corr` squares Pearson correlation and `R2_1to1` subtracts the ratio of squared error to total measured variation from one. RMSE and MAE use the measured unit. The receipt and `residuals.json` under `runs/<output_name>/` preserve role, original ID, source row, measured minus predicted values and direct predictions.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The profile can bind the target and ordered feature names for fitting, tighten diagnostic limits, and select the numerator and denominator bands and response name for raster sample preparation and validation. The default raster workflow uses Chl-a and B4/B3.

## Dev Note

None.

## Model Experience

### Sample preparation, OLS fit and validation

#### What the model sees

Preparation returns file references and declarations. Fit returns counts, training R², inference eligibility and file references. Validation returns four metrics, `max_abs_difference` and SHA-256 references. Per-point rows stay in files.

#### Token effect

Tool output size is independent of sample and predictor counts apart from the length of numeric values and references.

#### KV Cache effect

The tool introduces no cache setting. Its summary and file references appear in ordinary Session history.

## Known Limitations and Deferred Work

- HC3 inference assumes independent errors. The fit retains `out_of_sample_validation: NOT_RUN`. Only the separate validation tool evaluates holdout pixels. These checks establish neither causality nor scientific validity.
- The raster workflow fits one band ratio with an intercept. The numeric fit excludes categorical features, weights, SAR, SEM, MGWR and direct geometry ingestion.
