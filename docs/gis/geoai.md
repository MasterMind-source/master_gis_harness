---
description: "Plan Sichuan remote-sensing experiments, review GPU training, and check independent spatial holdout scores."
---

# Multi-source remote sensing and GeoAI modeling and evaluation

English | [中文](geoai.zh.md)

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Use two dates of satellite imagery to investigate water changes or plan a model for bridge detection, land cover or elevation. Set aside a whole area for a final test so you can see how the model behaves on places it has never trained on. The same approach lets you check water classification and slope prediction from a sample table on a CPU.

<a id="prepare-data-and-activate-capabilities"></a>

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

## ② Which pack to install and what real data to prepare

Use `gis-pack-remote-sensing.dspack` for imagery and `gis-pack-scenario-change-detection.dspack` for the change-detection setup, which also selects the terrain pack. For training and scoring, select `gis-pack-geoai-dev.dspack` separately from `gis-pack-workbench-all.dspack`. Ask the operator to stage the trusted release with `--include-dev` and pass `--authorize-geoai-dev` for CLI verification and startup, or confirm verification and startup individually in the desktop Launcher.

- **Imagery and labels.** Prepare both dates of Copernicus Sentinel-2 L2A for the Minjiang corridor in Sichuan, with aligned bands and a shared validity mask. Use OpenStreetMap bridge boxes, ESA WorldCover forest and permanent water labels, a Landsat water-change reference, or a Copernicus DEM in metres, according to the task. Record the dates and label sources. The second Landsat reference in the example is three days later than the corresponding Sentinel-2 image.
- **Table.** The verified western Sichuan table has 778 samples with elevation, distance to watercourses and vegetation indices from two dates. It uses WorldCover water labels and DEM-derived slope as a proxy in degrees. Use coordinates to group the samples by area and keep those groups out of the predictors.
- **Hardware.** Vision fitting needs a compatible NVIDIA CUDA GPU, an approved local GPU runtime and available VRAM and system RAM. The examples used one process on an 8 GB RTX 4060 Laptop GPU. Tabular fitting and independent scoring run on the CPU with the corresponding approved offline runtime. [Runtime requirements](../../packages/gis/sandbox-runner/README.md)

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

These excerpts come from live `deepseek-flash` turns. The English examples are translations of the recorded Chinese prompts.

### Ask what the machine can handle

> Use the training planner and the actual hardware inventory to check this machine's graphics card model, device ID, graphics memory and available system memory. Plan the small image tiles around at least four gigabytes of free graphics memory. Also explain how you'd run this little table on the CPU and why a whole area should be held out. Just give me a short plan.

### Plan a bridge detector or a water-change experiment

> I'm surveying bridges along the Minjiang River in Sichuan. I have Sentinel-2 images at ten-metre resolution and 23 bridge boxes from an open map. First enable the workbench's on-demand vision planning feature. Use it to draft a single-class detection experiment and a data preparation script. Just plan it, without trial runs, file conversion or a separate program. I'd like training, validation and the final blind test to cover different areas at least 800 metres apart. Briefly explain the model, how you'd cut the images into tiles and how we'd check the result.

![YOLO11 training and validation metrics for 80 epochs beside the planning conversation](../assets/manual/object-detection-training.png)

> I have Sentinel-2 images from two dates for the Minjiang corridor in Sichuan, plus a water-change reference made from Landsat. I want to find where the water surface changed. Could you use the workbench's on-demand vision experiment feature to draft a two-date change-detection experiment and a data preparation script? I'd use the west for training, the centre for validation and the entire east for a blind test. Explain how to align the images and cut them into 256-pixel squares, how to stay within graphics memory limits and which metrics to look at when water changes are rare. Give me the plan first and hold off on training.

![Change-detection plan, 40-epoch monitor and the independent holdout discussion](../assets/showcase/change-detection-training.webp)

### Plan land-cover segmentation and elevation regression

> I want to use Sentinel-2 imagery from the Minjiang corridor in Sichuan to identify forest and permanent water pixel by pixel. Use the aligned global land-cover map for labels, and ignore other land classes and invalid pixels for now. First enable the workbench’s on-demand vision planning feature and use it to draft a segmentation experiment and a data preparation script. I’d use the west for training, the centre for validation and the entire east for a blind test. Just make the plan for now with no runs. In plain language, explain how to tile the images, train with limited graphics memory and judge whether the blind test is reliable.

> I have Sentinel-2 imagery from around the Minjiang River in Sichuan and an aligned Copernicus elevation map. I want to estimate elevation from the imagery for each pixel as a continuous value in metres. Use the existing workbench vision feature to draft a training plan and the starting point for data preparation. Make the tiles 256 pixels on each side and train one tile at a time. Use the west for training, the centre for validation and hold back the entire east for the final blind test. Make the draft first and briefly explain how to keep neighbouring areas from ending up on both sides. Hold off on training and leave the existing data as it is.

### Ask for a plain-language readback of tabular results

> Explain in plain language the water classification and slope prediction we just did with the table data. Tell me how the test points were kept separate, how reliable each result is and what to watch out for when using the slope predictions.

![Independent tabular holdout results alongside Flash's interpretation](../assets/manual/spatial-holdout-results.png)

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## ④ How to read cards, approve runs and verify outputs

1. **Read the hardware and experiment plans.** Check the GPU ID, live free VRAM, system RAM, tile size, batch size, input files and output location. Freeze the geographic split before resampling or tiling. In the recorded Sichuan image experiments, the fit mounts contained training and validation only. Approve the exact input digests, driver and GPU budget for one training process. The host operator launches it under a lease and approves a separate CPU scoring run.
2. **Open Training monitor in the Web GIS preview.** Use **Open experiment** for live refresh when the browser supports directory access, or **Select files** to load a `metrics.jsonl` snapshot. Use the series to check learning progress and the independent report to judge geographic performance.
3. **Open the CPU holdout report.** Match the published ONNX graph and manifest to the training receipt, then match the frozen split and test artifacts against their recorded digests. Vision scoring uses offline ONNX Runtime on CPU with zero pickle or NumPy object arrays. Each valid source pixel is counted once for pixel tasks. The tabular run used readable coefficients and a separate spatial holdout.

| Experiment | What to read in the monitor or report | What the separate holdout showed |
| --- | --- | --- |
| YOLO11 bridge detection | Training loss, mAP at 0.50 and 0.50–0.95 overlap, and recall over 80 epochs | At the predeclared confidence threshold, all six detections were false positives and both bridges were missed. Both mAP scores were zero. |
| Land-cover segmentation | Loss, mean IoU, Dice and foreground fraction over 40 epochs | Accuracy was 94.67% because every valid pixel was predicted as forest. Water recall was zero. |
| Two-date water-change detection | Loss, F1, IoU and false-alarm rate over 40 epochs | With 230,599 valid pixels and eight labeled changes, all pixels were predicted stable. Change-class F1, IoU and recall were zero. |
| Continuous pixel regression | Validation RMSE, unbiased RMSE and loss over 40 epochs | On 255,224 valid pixels, RMSE was 921.93 m, mean bias was −900.32 m and R² was −20.46. |
| CPU tabular modeling | Split counts, classification confusion matrix and regression error in degrees | With 2 km blocks and a 100 m buffer, 114 samples were held out. Water classification macro F1 was 0.985. Slope RMSE was 9.32° and R² was 0.43. |

<a id="recover-from-common-errors"></a>

## ⑤ How to recover in plain language

**The split was rejected.** The CPU evaluator returned `SPLIT_MISMATCH` and published no score when given a different split for the same trained model. Use the exact original split and matching holdout files. If the block size, buffer, seed or reference grid needs to change, freeze a new split and retrain before scoring. Flash discussed the real refusal with this follow-up.

> The eastern blind test had 255,224 valid pixels. The mean absolute error was 900.3239 metres, the root mean squared error was 921.9336 metres and the coefficient of determination was −20.4568. Then I tried evaluating the same model with a different area split. The system said it didn't match the one locked at training time and refused to give a score. Explain in plain language what the three numbers tell us and why a different split makes the system stop. What would happen to the blind test if some areas slipped into training? How can we make the next test fair?

**The developer pack was refused.** The launch without a developer grant returned `DEVELOPER_GRANT_REQUIRED`. Ask the operator to use a trusted developer release and authorize that pack separately for verification and startup. Launch approval enables access to the developer tools. Fitting and scoring still require their own approvals.

<a id="honest-boundaries-and-advanced-tips"></a>

## ⑥ Honest boundaries and advanced tips

- The flagship rejects `gis-pack-geoai-dev.dspack` even with the developer grant. In the recorded experiments, Flash planned and interpreted results. The host operator started the approved CPU fit, the four fixed GPU trainers and independent scoring. No free-form GPU script ran. After the GPU worker exits, verify that the same device has no compute processes and is within 16 MiB above its baseline. Failed or unavailable telemetry quarantines the device.
- A completed training run and successful scoring describe execution. Decide on field use from the independent errors, missed positives and class counts. The recorded vision runs do not justify operational bridge, water-change or elevation mapping. The tabular scores describe the sampled geography and proxy labels. Keep the final holdout out of tuning and use a new independent area to check transfer.
