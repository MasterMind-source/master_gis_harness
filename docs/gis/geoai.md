# GeoAI hardware, training and evaluation

English | [中文](geoai.zh.md)

Use `gis-geoai-lab` for per-call approved CPU Python experiments, `gis-geoai-vision-guide` for vision preparation and driver parameters, and `gis-geoai-tabular-ml` for spatial classification and regression. Select and authorize the GeoAI developer pack before requesting these tools.

## Plan for available hardware

Run `geoai.plan_hardware` to plan precision, batch size, tile size, memory headroom and threads. The cross-platform hardware advisor reports `(detected, runnableInSandbox, isolationTier)` for `cuda`, `rocm`, `mps` and `cpu`. It discovers devices at runtime and uses stable GPU UUIDs where available. Sandbox readiness requires a worker probe. Current GIS sandboxes offer CPU execution and eligible CUDA workers. ROCm and MPS can appear in inventory while their GIS workers remain unavailable.

The shared SQLite WAL `ResourceBroker` follows five steps from Estimate through Reserve, Start and Heartbeat to Settle or Quarantine. Ordinary GIS jobs reserve CPU and RAM as well as training jobs. Adapter budgets govern applicable OMP, BLAS and GDAL thread counts and the GDAL cache. An approved training job leases a GPU exclusively by UUID. After confirmed process exit, release requires zero compute PIDs and VRAM usage no more than 16 MiB above the measured baseline on that UUID. Failed or unavailable checks enter `Quarantine` and retain capacity until a current reconciliation passes. Lease expiry alone cannot release the device. See the [runtime resource settings](../../packages/gis/sandbox-runner/README.md).

## Prepare data and train

1. Choose an on-demand guide for [object detection](../../skills/skill-geoai-object-detection/SKILL.md), [semantic segmentation](../../skills/skill-geoai-semantic-segmentation/SKILL.md), [bi-temporal change detection](../../skills/skill-geoai-change-detection/SKILL.md), [spatial tabular ML](../../skills/skill-geoai-spatial-machine-learning/SKILL.md) or [hardware and evaluation](../../skills/skill-geoai-hardware-evaluation/SKILL.md). The developer pack admits all five. Profiles expose at most ten model skills.
2. Use `geoai.scaffold_vision` or `geoai.scaffold_tabular` for a reviewable CPU preparation or fitting script. Freeze spatial train, validation and test blocks before tiling or fitting. Keep full scene footprints, CRS, affine transforms and padding for back-projection. The templates use JSON and numeric arrays and avoid `pickle` and `joblib` serialization. Approve the exact CPU script and input assets before running it.
3. Choose a reviewed CUDA driver for YOLO11 detection, semantic segmentation, bi-temporal change detection or pixel regression. The GPU trainer accepts only fixed drivers and approved parameters. Hardware advice grants no execution permission or lease.
4. Use `training-monitor` to review progress and hard faults. It allows up to five read-only AI consultations per task. Review any proposed changes before starting a separate run.

For a continuous target such as elevation, set `task` to `continuous_regression` and supply the physical `unit` to `geoai.scaffold_vision`. Use at least four populated spatial blocks. The CPU script isolates each block before resampling continuous data bilinearly and masks by nearest neighbor. The `pytorch_pixel_regression` driver trains `small_fcn_v1` only on valid labels and exports one self-contained opset 17 ONNX model. Lower validation RMSE, unbiased RMSE and loss indicate improvement.

See the [GeoAI Lab reference](../../packages/gis/geoai-lab/README.md) for input manifests, driver settings and artifact readback.

## Interpret offline evaluation

The offline CPU evaluator verifies SHA-256 digests and rejects pickle, executable model files and NumPy object arrays. `staticCheck` inspects model structure, finite tensors and available inference paths. Weights alone cannot establish accuracy. After choosing the model on development data, use `scoreHoldout` with the frozen geographic test split and independent labels. Keep these labels out of tuning.

- **Object detection.** Static ONNX inspection verifies the inline graph. A CPU inference smoke check requires ONNX Runtime. Labeled geospatial detection scores require frozen test scenes and prediction scoring after back-projection.
- **Segmentation and change detection.** ONNX Runtime scores class logits against labeled masks and reports mean IoU and F1.
- **Pixel regression.** The evaluator reports RMSE, signed bias (prediction minus label) and unbiased RMSE in the target unit. Pearson R is dimensionless. If either series is constant or too few samples remain, `pearsonRStatus` explains the missing correlation.
- **Spatial tabular ML.** The evaluator applies the exported JSON parameters to held-out features. Classification reports accuracy, macro F1 and a confusion matrix. Regression reports the same error and correlation metrics as pixel regression. Compare matched random and spatial cross-validation on training blocks to assess leakage.

For raster scoring, `uniqueValidPixels` excludes padding and invalid labels. Overlapping windows contribute the first valid prediction per source pixel in row, column and manifest order. Conflicting labels prevent scoring. The offline evaluation image includes ONNX Runtime and requires no PyTorch or scikit-learn.
