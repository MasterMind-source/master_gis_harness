---
description: "Fit cross-sectional ordinary least squares with statsmodels HC3 covariance."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-stat-regression

English | [中文](README.zh.md)

`spatial.regression.fit` fits one predeclared cross-sectional ordinary least squares model with an intercept and HC3 covariance. The release variant uses the pinned statsmodels worker on Fedora Linux x86-64. The bundle entry starts disabled.

## Deployment and contract

Provision a dedicated read-only runtime root outside the workspace. Install the wheel closure from the package’s `lib/backend-requirements.txt` using CPython 3.14.5. Run pip with `--require-hashes --only-binary=:all: --target /absolute/runtime`. Point the entry’s `runtimeRoot` at that root and its `workspaceRoot` at the writable Session workspace. Create its `runs/` directory before use. The DSH Session, Tools, local subprocess and sandbox-policy peers provide registration, execution and authorization. Linux bubblewrap supplies the isolated worker. The startup probe checks versions and an HC3 control.

Pass `model: ols_hc3`, a `data` file reference, `assumptions` with its evidence reference, `alpha` between zero and one, `multiple_testing: holm_all_parameters` and an unused `output_name`. Every file reference contains a workspace-relative `ref` below `assets/` and a lowercase hex `sha256`. The runner rejects symlinks, hard links and read-only Sessions. It snapshots the table and both receipts before fitting.

- `regression-data/1` carries `schema_id`, unique sample `ids`, numeric response `y`, rectangular predictor matrix `X`, `features`, `response_name`, `response_unit`, `sampling_unit`, `observation_window`, `missing_policy: reject` and `encoding_receipt`. Rows retain the input ID order. Provide 3–2,000 rows and 1–32 predictors, with more rows than fitted parameters. Each feature records `name`, `unit`, `source_field`, `encoding: numeric_identity`, empty `levels` and a null `reference_level`.
- `regression-encoding/1` carries `schema_id`, `status: completed`, the same `features`, `response_field` and `sources` with `id`, `source`, `license` and `sha256`.
- `regression-assumptions/1` carries `schema_id`, `status: completed`, a `basis` and a `declaration` matching the request’s `sampling`, `innovation`, `exogeneity` and `mean_specification`. Inference requires independent cross-sectional sampling, independent errors, asserted exogeneity and a predeclared linear mean. Unknown or incompatible inference assumptions leave coefficients and fitted values available with inferential fields null. Repeated or clustered sampling is rejected.

The fit, coefficients, fitted CSV, QC record and versioned manifest publish together under `runs/<output_name>/`. The manifest binds the input files, backend, call and output hashes. An existing result is protected by exclusive publication. The plug-in adds zero GIS package and service dependencies. The source table has a 2 MiB limit and each evidence file has a 64 KiB limit. The worker runs without network access, with one concurrent call, 1 GiB address space and 8 CPU seconds. The wall-clock limit defaults to 8 seconds. A cancellation received during successful publication reports `OUTPUT_COMMITTED` with the receipt reference.

## Model Experience

### OLS fit

#### What the model sees

The structured result contains sample and predictor counts, training R², inference eligibility and links to the fit and receipt. Coefficients and per-observation results stay in the files.

#### Token effect

Tool output size is independent of sample and predictor counts apart from the length of numeric values and references.

#### KV-cache effect

The tool introduces no cache setting. Its summary and file references appear in ordinary Session history.

## Known Limitations and Deferred Work

The numeric table represents one declared cross-section. Categorical features, weights, SAR, SEM, MGWR and direct geometry ingestion are outside this release. HC3 assumes independent errors for inference. The QC fields cover engineering and numerical checks, and scientific validity remains unverified. The tool reports in-sample association. Out-of-sample performance and causality are outside its scope.
