---
description: "Analyze multi-date Sentinel-2 imagery, train GeoAI models with spatially separated data, and score frozen holdout data offline."
---

# Multi-source remote sensing and GeoAI modeling and evaluation

English | [中文](geoai.zh.md)

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

## What problems it solves

Compare two dates of Sentinel-2 multispectral imagery. Use `raster.spectral_index` to calculate NDVI and McFeeters NDWI, then use `raster.change_detect` to map the signed NDVI difference and thresholded change classes. Pair imagery with a digital elevation model (DEM) or other labels for supervised learning.

Split data by geographic blocks so nearby or overlapping pixels do not leak across training, validation, and test sets. The reviewed CUDA drivers are `yolo11` for object detection, `pytorch_segmentation` for semantic segmentation, `pytorch_change_detection` for bi-temporal change detection, and `pytorch_pixel_regression` for continuous pixel targets such as elevation. Use `geoai.scaffold_tabular` for spatial tabular classification or regression on the CPU.

Evaluate the selected model on an independent geographic holdout with the offline CPU evaluator. It uses a frozen model and digest-bound inputs without loading pickle.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#prepare-data-and-activate-capabilities)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and confirm the run](#use-the-workbench-and-confirm-the-run)
- [Verify deliverables and scientific limits](#verify-deliverables-and-scientific-limits)
- [Recover from common errors](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

## Prepare data and activate capabilities

1. Stage both dates of Cloud Optimized GeoTIFF (COG) imagery, the DEM or other labels, and validity masks under a visible workspace directory such as `assets/geoai/`. Use workspace-relative paths without dot-prefixed components. Record dates, band identities, NoData, target units, and each input's CRS and affine transform. Check that the DEM and labels cover the imagery and align geographically in a common projected CRS in metres. Keep their native grids for regression preparation so interpolation stays within each spatial block.
2. In the desktop Launcher, **变化检测** (Change detection) selects `gis-pack-remote-sensing` and `gis-pack-terrain-hydro`. Selection supplies no asset approvals. The [packs.ts](../../packages/gis/launcher-core/src/packs.ts) compiler environment excludes `GIS_PACK_CONFIG`, and [supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) does not forward arbitrary desktop variables such as `GIS_RS_APPROVED_ASSETS`.
3. For spectral indices, the operator must set `GIS_RS_APPROVED_ASSETS` in the trusted Host environment before starting `dsh --profile gis-remote-sensing`. In a JSON array, register each approved physical Float32 reflectance raster and its band declaration by path and SHA-256. This [profile](../../packages/gis/bundle-manifest/profiles.json) includes `gis-rs-spectral` and omits `gis-rs-change`. [Spectral indices](../../packages/gis/rs-spectral/README.md)
4. For change detection, set `GIS_PACK_CONFIG` on a trusted built checkout to the path of a private JSON file with the complete `gis-rs-change` configuration. Set `workspaceRoot` and register in `pairs` the paths and SHA-256 digests of both NDVI rasters on the same grid, their shared mask and the dated declaration. Save the output of `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-remote-sensing` as a private Cordis overlay. Start `dsh --profile gis-core --patch <file>` with the spectral allowlist still set. [Host overlay](../../packages/gis/bundle-manifest/README.md#business-profile-compiler) · [Change detection](../../packages/gis/rs-change/README.md)
5. For training and evaluation, use a separate trusted developer release staged with `--include-dev`. Select `gis-pack-geoai-dev` alongside the remote-sensing pack when you need both. Keep the developer pack separate from the flagship full-workbench pack `gis-pack-workbench-all`. Each developer session needs explicit authorization. On the Launcher CLI, supply `--authorize-geoai-dev` for verification and again for startup. The desktop Launcher asks for each authorization separately. [Launcher setup](operations.md#choose-and-verify-packs)
6. Ask the host operator to provision the pinned local `gis-oci-gpu` training image and `gis-oci-eval` CPU evaluation image before working offline. Run `geoai.plan_hardware` with `workload: reviewed-gpu` to check CUDA sandbox readiness and review its VRAM recommendation against the live device. [GeoAI Lab reference](../../packages/gis/geoai-lab/README.md)
7. On an RTX-class device with 8 GB of VRAM, use one training process and keep other compute jobs off that GPU. Run the following on the GPU host before training. Record idle memory use and the compute process list for the selected GPU. Keep headroom in the approved budget for CUDA context and allocator use.

```bash
nvidia-smi
```

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Copy a prompt into the chat and replace the example paths and unit with your own. When a step requires a host operation, ask the instance operator to carry it out after you review the plan.

### Sentinel-2 indices and change

> Use the two Sentinel-2 dates in `assets/geoai/`. Verify the band mapping and convert to physical reflectance with cloud and NoData masks. Ask the operator to register the approved inputs and band declarations, then run `raster.spectral_index` on each date for NDVI (B04 red, B08 near-infrared) and McFeeters NDWI (B03 green, B08 near-infrared, `NDWI_MCFEETERS` with `mcfeeters-1996-v1`). Align the two NDVI rasters and comparison mask on one grid and have the operator register the pair. Show me the proposed signed thresholds, then use `raster.change_detect` to produce later minus earlier NDVI and a change-class raster. Report valid and excluded pixel counts and output paths.

### Spatially separated training data

For pixel regression, the preparation script reads numeric NPY assets declared in `assets/vision.json`. Give each image and label array its own north-up affine transform and align the binary validity mask to the native label grid.

> Use `geoai.scaffold_vision` with `task: continuous_regression` and `unit: m` for the imagery and DEM in `assets/geoai/`. Show me at least four populated spatial blocks, with disjoint training, validation, and test assignments. Freeze a common projected grid, block size, buffer, and seed. Split on the native grids before resampling and tiling. Resample continuous bands and labels bilinearly and validity masks by nearest neighbor within each block. Show me the exact CPU preparation script and input digests for approval before using `geoai.run_python`. Keep the test files out of the fit manifest.

### Continuous pixel regression on an 8 GB RTX GPU

> Check the `nvidia-smi` baseline and propose one reviewed CUDA process for `pytorch_pixel_regression` with `small_fcn_v1`, `tileSize: 256`, `batchSize: 1`, `gradAccumSteps: 4`, `amp: true`, `precision: fp16`, and `loss: huber`. Use the prepared target unit and a `vramBudgetMiB` within live headroom. Show me the GPU UUID and budget, the training and validation files and their recorded digests, and the SHA-256 of `eval/vision-fit.json` for approval. Ask the operator to use `approvedTrainer` with no test mount and export one self-contained opset 17 ONNX model.

### Offline CPU holdout evaluation

> Show me the frozen model, training manifest, and independent geographic holdout with their SHA-256 digests. Verify the holdout split matches the training `splitSha256`. After I approve, ask the operator to run `scoreHoldout` in the offline `gis-oci-eval` image with `CPUExecutionProvider` and zero pickle. Report `uniqueValidPixels`, RMSE, signed bias, unbiased RMSE, and Pearson R or its `pearsonRStatus`. Stop if the scorer returns `SPLIT_MISMATCH`.

<a id="use-the-workbench-and-confirm-the-run"></a>

## Use the workbench and confirm the run

The Web workbench screenshot shows the NDVI raster preview on the right and a pixel-regression and offline holdout summary in the conversation.

![NDVI preview beside a conversation summary of pixel-regression training and offline holdout evaluation](../assets/manual/manual-geoai-spectral-eval.png)

1. In the desktop Launcher, select **GeoAI 开发 · 需授权** and read the developer authorization notice. Confirm verification and startup separately. Each confirmation applies to one action.
2. In the Chinese Web client, check **GIS 能力引导** for available tools and missing capabilities and **GeoAI 实验与评估** for planning or CPU experiment results. Expand **原始参数与输出** when you need the exact fields and review any listed artifact paths.
3. Before GPU training or CPU holdout evaluation, explicitly approve each launch. Review the exact inputs, digests, and output destination, plus the driver and GPU budget for training or the frozen graph and test assets for evaluation. The host operator calls the trainer or evaluator after approval. Developer authorization only enables access to the developer pack.
4. In the Web GIS preview, expand **Training monitor** (训练监控). Use **Open experiment** (打开实验目录) for live refresh where the browser supports directory access, or **Select files** (选择文件) to open a `metrics.jsonl` snapshot. Detection logs show `mAP`. Continuous pixel regression logs can show `val_rmse`, `val_ubrmse`, and `val_loss`, and the panel also reads `rmse`, `mae`, `l1`, `mse`, and `huber` when those fields are present. Use the evaluation report for independent holdout scores.

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## Verify deliverables and scientific limits

Open the index, difference, and change-class GeoTIFFs in the preview. Confirm the acquisition order, shared grid and comparison mask. Check invalid-pixel counts and inspect thresholded areas against both dates. Clouds, shadows and seasonal changes can also produce spectral differences.

- **Check split isolation.** Keep at least four populated spatial blocks. Freeze the split before resampling and tiling, and verify `testVisible=false` in the training report. Choose the model using development data. For tabular modeling, compare paired random and spatial cross-validation (CV) on the same training set. Positive `spatialLeakageDelta` is the random CV advantage, measured as higher macro F1 for classification or lower RMSE for regression.
- **Freeze the pixel model and holdout.** Keep one self-contained opset 17 `published/model.onnx`, its `published/manifest.json` and the manifest digest from the training receipt. Retain the preparation record `eval/vision-holdout.json` and its bound test assets `split.json`, `rasters.npy`, `labels.npy`, `mask.npy`, and `windows.json`. Static inspection checks artifact structure. Use the labeled holdout to measure prediction performance.
- **Verify the offline score.** For pixel regression, segmentation, and change masks, `scoreHoldout` runs ONNX with `CPUExecutionProvider` in `gis-oci-eval`. It rejects pickle and NumPy object arrays and checks each file digest. Verify `evaluationMode: holdout_scored` and that `splitSha256` equals the SHA-256 of the exact frozen split file and the training manifest's split digest. The scorer counts each valid source pixel once by `(id, row, col)`. It skips padding and invalid labels, keeps the first valid prediction in scene, window row, window column, and manifest order, and rejects conflicting valid labels. Weights alone are refused with `VISION_GRAPH_REQUIRED`.
- **Interpret the metrics in context.** Pixel regression reports RMSE, signed bias (prediction minus label), and unbiased RMSE in the target unit. Pearson R is dimensionless. For a constant target with multiple samples, `pearsonRStatus` is `zero_variance_target` and the numeric correlation is omitted. Use labeled test scenes and score back-projected predictions for geographic object detection. Segmentation and change-mask scores use mean IoU and F1.
- **Check GPU cleanup.** After the worker exits, confirm that NVIDIA Management Library (NVML) telemetry on the same GPU UUID shows `computePids=[]` and VRAM back within 16 MiB above its measured baseline. A failed or unavailable check quarantines the GPU until reconciliation succeeds. [Runtime resource settings](../../packages/gis/sandbox-runner/README.md)

<a id="recover-from-common-errors"></a>

## Recover from common errors

Use the reported condition to decide which inputs or approvals to revisit.

| Symptom | Recovery |
| --- | --- |
| Developer capability missing or refused | Use a trusted developer release staged with `--include-dev`. Select `gis-pack-geoai-dev` separately from the flagship and grant `--authorize-geoai-dev` for each CLI verification and startup, or confirm each action in the desktop Launcher. |
| `SPLIT_MISMATCH` after changing split parameters or the grid | Restore the exact split and matching assets bound to the training run. If the block size, buffer, seed, or reference grid needs to change, prepare a new split and retrain before scoring. |
| `VISION_GRAPH_REQUIRED` | Use the published ONNX graph and its receipt-bound manifest. If you only have weights, obtain an ONNX export from the reviewed training run. |
| `GPU_BUSY` or CUDA out of memory | Wait for the active process to exit and verify the idle baseline. On an 8 GB GPU, retry only after settlement with one process, 256 × 256 tiles, batch size 1, accumulation 4, and FP16 AMP. Review a smaller tile and rebuild the fit data if the run still exceeds available VRAM. |
| Offline OCI image missing | Check the host OCI runtime with [`gis-doctor`](../../scripts/gis-doctor/README.md). Ask the operator to verify and load the pinned `gis-oci-gpu` or `gis-oci-eval` image from trusted offline media. |
| Random CV far outperforms spatial CV | Treat the gap as a leakage alert. Check for nearby samples, overlapping footprints, and blocks or buffers that are too small. Repeat the paired comparison on development data after correcting the split. Keep the test partition reserved for final scoring. |
