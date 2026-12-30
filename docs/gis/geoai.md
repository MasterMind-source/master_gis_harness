---
description: "Fit spatial tabular models on CPU, train vision models under an exclusive GPU lease, and evaluate frozen holdouts offline."
---

# GeoAI Spatial Modeling and Offline Evaluation

English | [中文](geoai.zh.md)

<a id="what-problems-it-solves"></a>

Use live hardware limits to plan a spatial experiment. During data preparation, freeze the geographic split before resampling or tiling. Fit a CPU tabular model or have the host train a vision model on a leased GPU. Evaluate the published model on the independent holdout with a zero-pickle offline CPU evaluator.

**Manual map**

- [Operations](operations.md#set-up-the-workbench)
- [Visualization Studio](visualization-studio.md#map-selection-and-visual-review)
- [Creation Mode](creation-mode.md#author-and-trial-extensions)
- [Computation Workflows](workflows.md#use-the-workbench-and-confirm-the-run)
- **GeoAI** (this page)
- [Domain Computation Recipes](domain-recipes.md#vector-and-spatial-sql)

**Contents**

- [Prerequisites and integrated packs](#prerequisites-and-packs)
- [Hardware inventory and leak-free spatial splits](#plan-for-available-hardware)
- [Spatial tabular modeling](#tabular-modeling)
- [Leased GPU vision training and monitoring](#prepare-data-and-train)
- [Zero-pickle offline CPU evaluation](#interpret-offline-evaluation)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries and next steps](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## Prerequisites and integrated packs

Verify the signed integrated packs and runtime before staging inputs. [Pack selection and verification](operations.md#choose-and-verify-packs)

| Task | Signed integrated pack and inputs |
| --- | --- |
| Imagery and label preparation | `gis-pack-remote-sensing.dspack` (or `gis-pack-scenario-change-detection.dspack`, which also adds terrain). For the Minjiang corridor, register two aligned Sentinel-2 L2A dates with a shared validity mask and record acquisition dates and label sources. |
| Model training and scoring | Select `gis-pack-geoai-dev.dspack` in a separate instance on a host that verifies POSIX private-key ownership and permissions. Native Windows cannot satisfy that check. `gis-pack-geoai-dev` and `gis-pack-workbench-all` are mutually exclusive. |
| Compute runtimes | Vision training uses an NVIDIA CUDA GPU and an approved local GPU runtime. Tabular fitting and independent scoring use an approved offline CPU runtime. [Runtime requirements](../../packages/gis/sandbox-runner/README.md) |

For a trusted developer release, pass `--include-dev` to both materialized staging commands before signing. This includes the developer pack and its prebuilt offline trial runner. [Publisher signing](operations.md#sign-a-release)

For the developer instance, pass `--authorize-geoai-dev` to both Launcher `verify` and Launcher `start`, or confirm the launch when master_gis prompts for authorization. A missing grant or a conflicting pack selection raises `DEVELOPER_GRANT_REQUIRED`.

In the Content center, **Session grants** reads the pending GeoAI CPU grant through `grantStatus(session)` without consuming it. Active developer authoring grants are visible here even when GeoAI Lab is unmounted.

For GPU container staging, set `GIS_GPU_PYTHON_ROOT` to the canonical absolute root of a standalone CPython 3.12 installation. Staging checks `bin/python3.12`, `lib/python3.12`, and the interpreter's target machine, prefix, SOABI, and extension suffix. It checks wheel compatibility with `cp312`, the architecture of 64-bit little-endian ELF binaries, and their declared dependencies for Python ABI compatibility. An incompatible runtime or wheel stops the build during staging.

<a id="plan-for-available-hardware"></a>

## Hardware inventory and leak-free spatial splits

Doctor v2 reports `geoai_cpu` and `geoai_gpu` separately. A missing GPU still permits core-only startup when core requirements are met. In the Content center, the mounted GeoAI Lab entry shows the reported `blocked` or `degraded` CPU status and its reason. Check the `geoai_gpu` tier separately before planning GPU training.

When the standard CUDA probe fails on Linux Docker, Doctor can retry without CDI using the same NVML-verified GPU mapping and read-only driver mounts as `approvedTrainer`. A passing probe reports readiness. Training still requires separate approval and an exclusive lease. [Environment checks](operations.md#choose-and-verify-packs)

1. **Hardware inventory.** Record GPU model, device UUID, live free VRAM, and available system RAM. Planning readouts report generic OCI GPU probe status and approved direct-UUID trainer status separately. The readouts are advisory and report `executionAuthorized: false`. Size tiles and batches within both memory budgets.
2. **Spatial grouping.** Define disjoint training, validation, and final test areas in projected metres with spatial buffers (e.g., west/center/east across the Minjiang corridor, or 800 m separation on 10 m bridge imagery).
3. **Frozen split.** In data preparation, freeze the block size, buffer, seed, reference grid, and input digests before resampling or tiling. Keep holdout files out of training and model selection and exclude group IDs from predictors.

> Check the GPU and available memory, then propose a tile size, batch size, and geographic holdout for this dataset.

**Expected result.** The hardware plan recommends a device, tile and batch settings, and memory budgets. The geographic split is a proposal to freeze with the input digests during data preparation.

<a id="tabular-modeling"></a>

## Spatial tabular modeling

1. **Sample table.** Use elevation, watercourse distance, and two-date vegetation indices as numeric features. Use ESA WorldCover water labels for classification and DEM slope (degrees) for regression, with 2 km blocks and 100 m buffers.
2. **Approved CPU fit.** Review the preparation/fitting script, features, target, split, inputs, and output path. Launch the approved CPU fit to save the JSON model and development metrics.
3. **Validation checks.** Inspect split counts, confusion matrices, and degree errors before sending the frozen test set to independent CPU scoring.

> Fit a water classifier and a slope regressor on this sample table. Use spatial blocks and report the split counts and validation metrics.

**Expected result.** The CPU fit saves a frozen split and a readable JSON model, reports sample counts for each split, and produces validation metrics and cross-validation metrics if enabled. The default estimator is a constant baseline. Only linear estimators produce coefficients. Keep the test set isolated during model selection and score it separately in an independent CPU run.

![Tabular spatial holdout report with classification and regression results](../assets/manual/spatial-holdout-results.png)

<a id="prepare-data-and-train"></a>

## Leased GPU vision training and monitoring

GPU training runs through the trusted Host's fixed `approvedTrainer`. Use a release packaged with `--include-dev` and authorize verification and startup separately with `--authorize-geoai-dev` or the corresponding desktop confirmation. Each training run still needs its own approval for the fixed driver, inputs, and VRAM budget. Raw GPU scripts return `BLOCKED_NO_HW_VRAM_ISOLATION`. Use the per-call approved CPU route for custom preparation.

1. **On-demand planning.** Use Web chat to request a vision experiment plan and CPU data preparation scripts. Verify image and label alignment, validity masks, the frozen geographic split, and fixed trainer selection before requesting training approval.
2. **Exclusive GPU approval.** Check exact input digests, GPU UUID, the approved fixed driver, VRAM budget, and tile and batch sizes. Limit mounts to training and validation data. Training starts only after approval when the host calls `approvedTrainer` to launch one process on one GPU under an exclusive lease.
3. **Live monitoring.** In Web GIS preview, open **Training monitor → Session run** to follow an authorized CPU or GPU training run in the current session. Automatic selection chooses the latest active run, then the most recent completed run if none are active. Pick checkpoints and thresholds on validation data.

For local file inspection, use **Open experiment** to refresh from an experiment directory or **Select files** for a `metrics.jsonl` snapshot. The shared `metricsMiB` limit caps `metrics.jsonl` at 1–64 MiB, default 4, and the panel locks the setting when the host supplies it. `pointLimit` allows 100–2,000 chart points (default 500), and `pollSeconds` allows a 1–30 s refresh interval (default 2 s).

The host registers training with the live session through `gisTrainingMonitor.registerTraining`. `session/listTrainingRuns(sessionId)` returns `metricsMiB` and `runs`. Each run has `runId`, `kind` (`cpu` or `gpu`), `model`, `status` (`active` or `completed`), `startedAt`, and optional `finishedAt`.

`session/readTrainingMetrics(sessionId, runId, cursor?)` returns `rows`, `cursor`, `reset`, and `more`, with up to 128 KiB read at a time. Both RPCs are `owner-only` in LiveShare. The list is scoped to the current session, and cross-session or invalid run lookups return `null` without details. The RPC responses contain no host directory paths.

| Task | Setup | Monitored metrics |
| --- | --- | --- |
| YOLO11 bridge detection | Single class from OSM bridge boxes. Preserve geographic buffer during tiling. | Loss, mAP@0.50, mAP@0.50–0.95, recall. |
| Two-date water-change detection | Two aligned dates, a shared mask, and a Landsat change reference. Use 256 × 256 tiles. | Loss, change F1, IoU, recall, false-alarm rate. |
| Land-cover segmentation | Aligned ESA WorldCover forest and permanent water labels. Mask other/invalid pixels. | Loss, mIoU, Dice, foreground fraction. |
| Continuous pixel regression | Aligned Copernicus DEM target (metres). Start at 256 × 256 tiles, batch size 1 under tight VRAM. | Loss, validation RMSE, unbiased RMSE. |

> Draft a single-class YOLO11 experiment for the registered bridge boxes. Include spatial splits and a data preparation script.

![YOLO11 training and validation metrics in Training monitor](../assets/manual/object-detection-training.png)

> Plan a two-date water-change experiment with the registered imagery and reference mask. Include alignment, tiling, and metrics for rare changes.

![Two-date change-detection plan and Training monitor](../assets/showcase/change-detection-training.webp)

> Draft a segmentation experiment for forest and permanent water using the registered land-cover labels.

> Draft a pixel regression experiment to estimate elevation in metres from the registered imagery and DEM.

**Expected result.** Approved trainers record training/validation history and publish a model with a receipt. Evaluate transfer on the independent holdout.

<a id="interpret-offline-evaluation"></a>

## Zero-pickle offline CPU evaluation

1. **Published model selection.** Match the published ONNX graph and manifest digests for vision or the JSON model and feature order for tabular prediction to the training receipt.
2. **Independent CPU scoring.** Match the original split and test file digests. After separate approval, the host calls `scoreHoldout` to run the offline CPU evaluator. It uses ONNX Runtime for vision and JSON for tabular models. It rejects pickle and NumPy object arrays.
3. **Holdout interpretation.** Read the test summary alongside valid sample, pixel, or object counts, confusion counts, and positive-class recall. Check rare water or change labels separately.

For the host scoring run, report the sample counts, task metrics, and largest sources of error.

**Expected result.** Scores bind to model and test-file digests, counting each valid source pixel once across overlapping tiles.

| Metric | Meaning | Reading guide |
| --- | --- | --- |
| Macro F1 | Unweighted mean of per-class F1. | Always pair with per-class scores and sample counts for rare classes. |
| IoU / mIoU / Dice | Overlap ratios (intersection/union and `2×overlap/(pred+ref)`). | Inspect water/change classes separately from dominant classes. |
| Recall / false-alarm / foreground fraction | Positive hit rate, negative false-flag rate, predicted positive share. | Compare predicted vs. reference foreground fraction to detect collapse to the majority class. |
| mAP@0.50 / mAP@0.50–0.95 | Mean average precision at box IoU 0.50 and averaged over 0.50–0.95. | Check false positives and missed objects at the validation-chosen threshold. |
| MAE / RMSE / unbiased RMSE / mean bias | Mean absolute error, root mean square error, bias-removed RMSE, and mean signed error in target units (m or °). | Compare RMSE with unbiased RMSE to assess systematic bias. |
| R² | Variance explained relative to holdout mean baseline. | Negative values underperform the mean. R² is undefined for constant targets or 1 valid pixel. |

In the Sichuan water-change example, offline evaluation of the frozen eastern holdout after 40 training epochs found that the model predicted every valid pixel as stable. It missed all eight labeled changes, yielding change-class F1 and IoU of 0.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | Missing developer grant at Launcher verification or startup, or a conflicting pack selection. | Select the developer pack in a separate instance and pass `--authorize-geoai-dev` at both Launcher steps, or confirm the launch when master_gis prompts for authorization. |
| Pack switch reports `manual-recovery-required` with `DEVELOPER_GRANT_REQUIRED` | The replacement failed to start. Rollback restored the previous `gis-pack-geoai-dev` selection and left the instance stopped. | In **Settings → Packs**, select **Authorize and restart GeoAI**. Starting the restored developer pack requires fresh authorization. |
| `SPLIT_MISMATCH` | The evaluator publishes no score if the split digest is missing or altered. | Restore original split/test files, or freeze a new split and retrain before scoring. |
| GPU training blocked by insufficient resources or a lease conflict | Free VRAM/RAM falls below the requested budget or another job holds the lease. | Refresh hardware inventory, reduce tile/batch size, or wait for lease release. |
| Training exits before model publication | The approved trainer did not produce a verified model and receipt. | Inspect the run status and available training metrics, and resolve the reported failure before retrying. Request fresh approval if the input or resource budget changes. |
| GPU quarantined after exit | Post-run cleanup telemetry failed or was unavailable. | Have the host operator inspect the device and reconcile the lease with a passing telemetry check. |
| Training monitor cannot open directory | Browser lacks directory access API. | Use **Select files** to load `metrics.jsonl`. |
| `CONFIG` or `WATCHDOG_LOST` | The trainer and session monitor have different `metricsMiB` limits, or required monitoring is unavailable or lost. | Match the trainer and monitor limits and check monitor availability before retrying. |
| `INVALID_METRICS` | The reviewed CPU script emitted invalid metric rows or `metrics.jsonl` exceeded `metricsMiB`. | Check the JSON lines and reduce the metrics output to fit the configured limit. |
| `OUTPUT_QC_FAILED` | CPU trainer output failed verification, for example when `metrics.jsonl` was missing or exceeded `metricsMiB`. | Check the reported output files and capacity before retrying or accepting a model. |
| `VISION_GRAPH_REQUIRED` | Evaluation request supplies weights without a verified ONNX graph. | Point evaluation to the published ONNX graph and manifest bound to the training receipt. |
| Conflicting integrated packs | `gis-pack-workbench-all.dspack` and `gis-pack-geoai-dev.dspack` are mutually exclusive even with developer authorization. | Select the developer pack in a separately authorized instance. |
| Stage awaiting approval | CPU fitting, GPU training, and offline evaluation each require execution approval. | Review and approve the exact inputs and outputs for the pending stage. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

- **Trainer and lease limits.** Vision training uses four fixed trainers. Free-form GPU scripts are prohibited. After exit, confirm zero compute PIDs and a VRAM delta of at most 16 MiB above baseline before releasing the lease.
- **Scientific suitability.** Use the independent holdout error, missed positives, and sample counts to judge suitability for deployment. Training and validation metrics guide model selection. Keep target units, label sources, and the spatial split with the report.
- **Reproducible review.** Use [workflow approvals and receipts](workflows.md#use-the-workbench-and-confirm-the-run) to review the execution record and [archive delivery](workflows.md#deliver-engineering-and-ro-crate) to trace published results to inputs. Use [scientific format recipes](domain-recipes.md#scientific-formats) to check alignment and source metadata before preparing tiles.
