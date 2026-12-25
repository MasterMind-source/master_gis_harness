---
description: "Plan Sichuan remote-sensing experiments, review GPU training, and check independent spatial holdout scores."
---

# Multi-source remote sensing and GeoAI modeling and evaluation

English | [中文](geoai.zh.md)

Plan bridge detection, land-cover segmentation, two-date water-change detection, or pixel-level elevation regression from satellite imagery. Use CPU models for tabular water classification and slope prediction. Reserve independent areas for final evaluation.

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and packs

| Task | Pack and inputs |
| --- | --- |
| Prepare imagery and labels | Use `gis-pack-remote-sensing.dspack`. The `gis-pack-scenario-change-detection.dspack` scenario also selects the terrain pack. For the Sichuan Minjiang corridor example, register two dates of Copernicus Sentinel-2 L2A imagery with aligned bands and a shared validity mask. Record acquisition dates and label sources. |
| Train or score a model | Stage a trusted release with `--include-dev` and select `gis-pack-geoai-dev.dspack` in a separate instance. Pass `--authorize-geoai-dev` for both CLI verification and startup, or confirm each action separately in the desktop Launcher. |
| Configure execution | For vision training, provision a compatible NVIDIA CUDA GPU and an approved local GPU runtime. For tabular fitting and independent scoring, provide the approved offline CPU runtime. [Runtime requirements](../../packages/gis/sandbox-runner/README.md) |

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="ask-the-ai-directly"></a>

## Plan hardware and prevent spatial leakage

1. **Inventory the host.** Record the GPU model and device ID, live free VRAM, and available system RAM. The planning readout reports generic OCI GPU probe status and approved direct-UUID trainer status separately (`executionAuthorized: false` until the host operator approves and launches under `superviseGpu`). Size tiles and batches to fit both budgets. For example, plan small tiles for one process with 4 GiB of free VRAM if the host can supply it.
2. **Define spatial groups.** Use projected coordinates in metres for scene footprints or sample blocks. Assign distinct areas to training, validation, and final testing, with a buffer between splits. For the corridor, use the west for training, the center for validation, and the entire east for testing. A bridge detection example uses 10 m imagery and an 800 m separation.
3. **Freeze the split before resampling or tiling.** Record block size, buffer, seed, reference grid, and input digests. Keep holdout files out of the fit and model selection. Keep spatial group identifiers out of the predictors.

> Check the GPU and available memory, then propose a tile size, batch size, and geographic holdout for this dataset.

**Expected result** · A plan identifies the physical device and memory budgets. The frozen split and its input records identify the training, validation, and final test areas.

## Fit and assess spatial tabular models

1. **Prepare the sample table.** Use elevation, distance to watercourses, and vegetation indices from two dates as numeric predictors. Use ESA WorldCover water labels for classification and DEM-derived slope in degrees as a regression proxy. Keep coordinates for spatial grouping. A starting configuration is 2 km blocks with a 100 m buffer. Check that each split contains enough samples and represents the intended classes.
2. **Review and approve the CPU fit.** Review the generated preparation and fitting script, feature and target fields, split, input files, and output location. Have the host operator start the approved fit and save the JSON model and development metrics.
3. **Check the table outputs.** Review samples per split, the classification confusion matrix, and validation errors in degrees for slope regression. Send the frozen test set to the separate CPU scoring run after model selection.

> Fit a water classifier and a slope regressor on this sample table. Use spatial blocks and report the split counts and validation metrics.

**Expected result** · The output includes a frozen split, a readable JSON model with coefficients for a linear fit, and metrics that identify the evaluated samples.

![Tabular spatial holdout report with classification and regression results](../assets/manual/spatial-holdout-results.png)

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

<a id="use-the-workbench-and-confirm-the-run"></a>

## Plan and monitor vision training

1. **Enable vision planning and prepare a draft.** Use the workbench's on-demand vision planner to generate the task setup and CPU data preparation script. Check image and label alignment, validity masks, the geographic split, and the proposed training driver.
2. **Review and approve one training process.** Check the exact input digests, GPU ID, driver, VRAM budget, tile and batch sizes, and output location. Confirm the fit mounts contain only training and validation data. Have the host operator launch the approved trainer under the GPU lease.
3. **Monitor the run.** Open **Training monitor** in the Web GIS preview. Use **Open experiment** for live refresh when the browser supports directory access, or **Select files** to load a `metrics.jsonl` snapshot. Choose the model and any confidence threshold using validation data.

| Task | Setup | Monitor |
| --- | --- | --- |
| YOLO11 bridge detection | Use OpenStreetMap bridge boxes and a single detection class. Check the boxes against the source imagery and preserve the geographic buffer when tiling. | Loss, mAP at 0.50 and 0.50–0.95 box overlap, and recall. |
| Two-date water-change detection | Align both dates to one grid with a shared mask. Use a Landsat water-change reference, check acquisition date differences, and consider 256 × 256 tiles. | Loss, change-class F1, IoU, recall, and false-alarm rate. |
| Land-cover segmentation | Align ESA WorldCover forest and permanent water labels with the image. Mask other classes and invalid pixels for this two-class task. | Loss, mean IoU, Dice, and foreground fraction. |
| Continuous pixel regression | Use an aligned Copernicus DEM as the target in metres. Start with 256 × 256 tiles and a batch size of one if the memory budget requires it. | Loss, validation RMSE, and unbiased RMSE. |

> Draft a single-class YOLO11 experiment for the registered bridge boxes. Include spatial splits and a data preparation script.

![YOLO11 training and validation metrics in Training monitor](../assets/manual/object-detection-training.png)

> Plan a two-date water-change experiment with the registered imagery and reference mask. Include alignment, tiling, and metrics for rare changes.

![Two-date change-detection plan and Training monitor](../assets/showcase/change-detection-training.webp)

> Draft a segmentation experiment for forest and permanent water using the registered land-cover labels.

> Draft a pixel regression experiment to estimate elevation in metres from the registered imagery and DEM.

**Expected result** · The approved trainer records learning and validation metrics and publishes a model with a receipt. Use the independent holdout report to judge geographic performance.

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## Score the holdout offline on CPU

1. **Select the published model.** For vision, match the ONNX graph and manifest digests to the training receipt. For tabular models, use the published JSON model and match its feature order.
2. **Approve and run independent scoring.** Match the original split and test files to their recorded digests. Keep held-out table rows in the frozen test order. Have the host operator start the separately approved CPU evaluation after model selection.
3. **Read the holdout report.** Check the valid sample, pixel, or object counts alongside scores. For bridge detection, check false positives and missed bridges at the confidence threshold chosen on validation. For rare water and change classes, inspect positive-class recall and the confusion counts alongside aggregate scores.

> Score the published model on its frozen holdout. Report the sample counts, task metrics, and the largest sources of error.

**Expected result** · The report binds scores to the model and the independent test files. Pixel scoring counts each valid source pixel once, including where tiles overlap.

| Metric | What it measures | How to read it |
| --- | --- | --- |
| Macro F1 | The unweighted mean of per-class F1, where F1 combines precision and recall. | Check individual class scores and counts alongside the mean, especially for rare water samples. |
| IoU, mean IoU (mIoU), Dice | IoU divides overlap by union. mIoU averages across classes. Dice divides twice the overlap by the sum of predicted and reference areas. | Higher values indicate better overlap. Inspect the water or change class separately from common classes. |
| Recall, false-alarm rate, foreground fraction | Recall is the share of positives detected. False-alarm rate is the share of reference negatives flagged. Foreground fraction is the share of valid pixels labeled foreground. | Check missed positives and false alarms together. Compare predicted foreground fraction with the reference to spot a model that predicts only the dominant class. |
| mAP@0.50, mAP@0.50–0.95 | Mean average precision across classes at box IoU 0.50, or averaged over IoU thresholds from 0.50 to 0.95. | Higher is better. Use the threshold sweep to assess localization and check false positives and misses at the selected confidence threshold. |
| MAE, RMSE, unbiased RMSE, mean bias | MAE averages absolute errors. RMSE gives more weight to large errors. Unbiased RMSE removes the mean error before computing RMSE. Mean bias is the average signed prediction error. | Read these in target units, metres for elevation or degrees for slope. Compare RMSE with unbiased RMSE to gauge the effect of systematic error. |
| R² | Compares squared error with the error of predicting the holdout mean. | A negative value indicates worse performance than the mean baseline. A constant target or a single valid pixel has no R². |

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | The developer pack lacks explicit authorization at verification or startup. | Stage the trusted developer release with `--include-dev` and authorize verification and startup separately. For CLI use, pass `--authorize-geoai-dev` at each step. |
| `SPLIT_MISMATCH` | The training split digest is missing or differs from the supplied split. The evaluator publishes no score. | Restore the exact original split and corresponding test files. If block size, buffer, seed, or the reference grid changes, freeze a new split and retrain before scoring. |
| GPU training cannot start within the budget | Live free VRAM or system RAM is insufficient, or the device lease is unavailable. | Refresh the inventory. Review smaller tiles or batches, or wait for an eligible device, then approve the revised plan. |
| GPU is quarantined after training | Cleanup telemetry failed or was unavailable. | Have the host operator inspect the same device and reconcile the lease with a fresh passing telemetry check. |
| Training monitor cannot open the experiment directory | The browser lacks directory access. | Use **Select files** to load the experiment's `metrics.jsonl` snapshot. |
| `VISION_GRAPH_REQUIRED` | The evaluation request contains weights without a verified ONNX graph. | Use the published ONNX graph and the manifest bound to the training receipt. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Known limitations

- `gis-pack-workbench-all.dspack` rejects `gis-pack-geoai-dev.dspack` even with a developer grant. Pack authorization grants tool access. CPU fitting, GPU training, and independent scoring each require execution approval.
- The assistant can plan experiments and interpret results. The host operator launches approved fits and scoring. Vision training uses four fixed trainers and one leased GPU for a single process. Free-form GPU scripts are prohibited. After exit, verify zero compute processes and memory at most 16 MiB above baseline on that GPU.
- Independent vision scoring uses offline ONNX Runtime on CPU. Pickle and NumPy object arrays are prohibited.
- Training and scoring completion establish execution only. Treat the example vision models as exploratory for bridge, water-change, and elevation mapping. Base operational use on independent errors, missed positives, and class counts. Small samples and proxy labels limit generalization. Keep the holdout out of tuning and check transfer on a new independent area.
