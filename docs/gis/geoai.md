---
description: "Plan hardware-aware remote-sensing experiments, prevent spatial leakage, monitor leased GPU training, and score frozen holdouts offline on CPU."
---

# Remote Sensing and GeoAI Modeling & Evaluation

English | [中文](geoai.zh.md)

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

This manual covers **Pillar 4 (GeoAI Modeling, Training & Evaluation)**: hardware and VRAM inventory, leak-free spatial splits, spatial tabular modeling, leased GPU vision training (detection, change detection, segmentation, pixel regression), and zero-pickle offline CPU evaluation.

**Contents**

- [Prerequisites and integrated packs](#prepare-data-and-activate-capabilities)
- [Hardware inventory and spatial splits](#plan-for-available-hardware)
- [Spatial tabular modeling](#spatial-tabular-modeling)
- [Vision training and monitoring](#prepare-data-and-train)
- [Offline zero-pickle CPU evaluation](#verify-deliverables-and-scientific-limits)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and integrated packs

| Task | Signed integrated pack and inputs |
| --- | --- |
| Imagery and label preparation | `gis-pack-remote-sensing.dspack` (or `gis-pack-scenario-change-detection.dspack`, which also adds terrain). For the Minjiang corridor, register two aligned Sentinel-2 L2A dates with a shared validity mask and record acquisition dates and label sources. |
| Model training and scoring | Stage a trusted developer release with `--include-dev`, select `gis-pack-geoai-dev.dspack` in a separate instance, and pass `--authorize-geoai-dev` at both verification and startup (or confirm both separately in the Launcher). |
| Compute runtimes | NVIDIA CUDA GPU + approved local GPU runtime for vision training; approved offline CPU runtime for tabular fitting and independent scoring. [Runtime requirements](../../packages/gis/sandbox-runner/README.md) |

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="ask-the-ai-directly"></a>

## Hardware inventory and spatial splits

1. **Hardware inventory.** Record GPU model, device UUID, live free VRAM, and available system RAM. Planning readouts report generic OCI GPU probe status and approved direct-UUID trainer status separately (`executionAuthorized: false` until approved and launched under `superviseGpu`). Size tiles and batches within both budgets.
2. **Spatial grouping.** Define disjoint training, validation, and final test areas in projected metres with spatial buffers (e.g., west/center/east across the Minjiang corridor, or 800 m separation on 10 m bridge imagery).
3. **Frozen split.** Freeze block size, buffer, seed, reference grid, and input digests before resampling or tiling; keep holdout files out of training/selection and exclude group IDs from predictors.

> Check the GPU and available memory, then propose a tile size, batch size, and geographic holdout for this dataset.

**Expected result.** The plan binds physical device and memory budgets to a frozen geographic split with recorded input digests.

<a id="spatial-tabular-modeling"></a>

## Spatial tabular modeling

1. **Sample table.** Use elevation, watercourse distance, and two-date vegetation indices as numeric features; use ESA WorldCover water labels for classification and DEM slope (degrees) for regression, with 2 km blocks and 100 m buffers.
2. **Approved CPU fit.** Review the preparation/fitting script, features, target, split, inputs, and output path; launch the approved CPU fit to save the JSON model and development metrics.
3. **Validation checks.** Inspect split counts, confusion matrices, and degree errors before sending the frozen test set to independent CPU scoring.

> Fit a water classifier and a slope regressor on this sample table. Use spatial blocks and report the split counts and validation metrics.

**Expected result.** Produces a frozen split, readable JSON model (with linear coefficients), and split-level validation metrics.

![Tabular spatial holdout report with classification and regression results](../assets/manual/spatial-holdout-results.png)

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

<a id="use-the-workbench-and-confirm-the-run"></a>

## Vision training and monitoring

1. **On-demand planning.** Enable vision planning to generate task configuration and CPU data preparation scripts; verify image/label alignment, validity masks, geographic split, and fixed trainer selection.
2. **Single-process GPU approval.** Check exact input digests, GPU UUID, driver, VRAM budget, tile/batch sizes, and mounts (training/validation only); launch under the host GPU lease.
3. **Live monitoring.** Open **Training monitor** in Web GIS preview via **Open experiment** (live refresh) or **Select files** (`metrics.jsonl` snapshot) and pick checkpoints/thresholds on validation data.

| Task | Setup | Monitored metrics |
| --- | --- | --- |
| YOLO11 bridge detection | Single class from OSM bridge boxes; preserve geographic buffer during tiling. | Loss, mAP@0.50, mAP@0.50–0.95, recall. |
| Two-date water-change detection | Two aligned dates + shared mask + Landsat change reference; 256 × 256 tiles. | Loss, change F1, IoU, recall, false-alarm rate. |
| Land-cover segmentation | Aligned ESA WorldCover forest and permanent water labels; mask other/invalid pixels. | Loss, mIoU, Dice, foreground fraction. |
| Continuous pixel regression | Aligned Copernicus DEM target (metres); start at 256 × 256 tiles, batch size 1 under tight VRAM. | Loss, validation RMSE, unbiased RMSE. |

> Draft a single-class YOLO11 experiment for the registered bridge boxes. Include spatial splits and a data preparation script.

![YOLO11 training and validation metrics in Training monitor](../assets/manual/object-detection-training.png)

> Plan a two-date water-change experiment with the registered imagery and reference mask. Include alignment, tiling, and metrics for rare changes.

![Two-date change-detection plan and Training monitor](../assets/showcase/change-detection-training.webp)

> Draft a segmentation experiment for forest and permanent water using the registered land-cover labels.

> Draft a pixel regression experiment to estimate elevation in metres from the registered imagery and DEM.

**Expected result.** Approved trainers record training/validation history and publish a model with a receipt; evaluate transfer on the independent holdout.

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## Offline zero-pickle CPU evaluation

1. **Published model selection.** Match ONNX graph and manifest digests (vision) or JSON feature order (tabular) to the training receipt.
2. **Independent CPU scoring.** Match original split and test file digests and run the separately approved offline CPU evaluator.
3. **Holdout interpretation.** Read scores alongside valid sample/pixel/object counts, confusion counts, and positive-class recall (especially for rare water/change labels).

> Score the published model on its frozen holdout. Report the sample counts, task metrics, and the largest sources of error.

**Expected result.** Scores bind to model and test-file digests, counting each valid source pixel once across overlapping tiles.

| Metric | Meaning | Reading guide |
| --- | --- | --- |
| Macro F1 | Unweighted mean of per-class F1. | Always pair with per-class scores and sample counts for rare classes. |
| IoU / mIoU / Dice | Overlap ratios (intersection/union and `2×overlap/(pred+ref)`). | Inspect water/change classes separately from dominant classes. |
| Recall / false-alarm / foreground fraction | Positive hit rate, negative false-flag rate, predicted positive share. | Compare predicted vs. reference foreground fraction to detect collapse to the majority class. |
| mAP@0.50 / mAP@0.50–0.95 | Mean average precision at box IoU 0.50 and averaged over 0.50–0.95. | Check false positives and missed objects at the validation-chosen threshold. |
| MAE / RMSE / unbiased RMSE / mean bias | Absolute, squared, bias-removed, and signed errors in target units (m or °). | Compare RMSE vs. unbiased RMSE to isolate systematic bias. |
| R² | Variance explained relative to holdout mean baseline. | Negative values underperform the mean; undefined for constant targets or 1 valid pixel. |

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | Missing explicit developer grant at verification or startup. | Stage with `--include-dev` and pass `--authorize-geoai-dev` at both verification and startup (or confirm both in Launcher). |
| `SPLIT_MISMATCH` | Missing or altered split digest; evaluator publishes no score. | Restore original split/test files, or freeze a new split and retrain before scoring. |
| GPU training refused under budget | Insufficient free VRAM/RAM or active lease conflict. | Refresh hardware inventory, reduce tile/batch size, or wait for lease release. |
| GPU quarantined after exit | Post-run cleanup telemetry failed or was unavailable. | Have the host operator inspect the device and reconcile the lease with a passing telemetry check. |
| Training monitor cannot open directory | Browser lacks directory access API. | Use **Select files** to load `metrics.jsonl`. |
| `VISION_GRAPH_REQUIRED` | Evaluation request supplies weights without a verified ONNX graph. | Point evaluation to the published ONNX graph and manifest bound to the training receipt. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries

- **Pack exclusivity & approvals.** `gis-pack-workbench-all.dspack` rejects `gis-pack-geoai-dev.dspack` even with developer authorization. Pack grants unlock tools; CPU fitting, GPU training, and evaluation each require separate execution approval.
- **Fixed trainers & GPU hygiene.** Vision training uses four fixed trainers and one leased GPU per process; free-form GPU scripts are prohibited. Verify zero compute PIDs and ≤ 16 MiB VRAM delta above baseline after exit.
- **Zero-pickle scoring.** Offline CPU vision scoring uses ONNX Runtime; pickle and NumPy object arrays are prohibited.
- **Scientific scope.** Completed runs establish execution only; base operational decisions on independent holdout error, missed positives, and sample counts. [Back to overview](../../README.md)
