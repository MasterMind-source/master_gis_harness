# GeoAI hardware, training and evaluation

English | [中文](geoai.zh.md)

Use `gis-geoai-lab` for per-call approved CPU Python experiments, `gis-geoai-vision-guide` for vision preparation and driver parameters, and `gis-geoai-tabular-ml` for spatial classification and regression. Select and authorize the GeoAI developer pack before requesting these tools.

## Plan for available hardware

Run `geoai.plan_hardware` to plan precision, batch size, tile size, memory headroom and threads. The cross-platform hardware advisor reports `(detected, runnableInSandbox, isolationTier)` for `cuda`, `rocm`, `mps` and `cpu`. It discovers devices at runtime and uses stable GPU UUIDs where available. Sandbox readiness requires a worker probe. Current GIS sandboxes offer CPU execution and eligible CUDA workers. ROCm and MPS can appear in inventory while their GIS workers remain unavailable.

The shared SQLite WAL `ResourceBroker` follows five steps from Estimate through Reserve, Start and Heartbeat to Settle or Quarantine. Ordinary GIS jobs reserve CPU and RAM as well as training jobs. Adapter budgets govern applicable OMP, BLAS and GDAL thread counts and the GDAL cache. An approved training job leases a GPU exclusively by UUID. After confirmed process exit, release requires zero compute PIDs and VRAM usage no more than 16 MiB above the measured baseline on that UUID. Failed or unavailable checks enter `Quarantine` and retain capacity until a current reconciliation passes. Lease expiry alone cannot release the device. See the [runtime resource settings](../../packages/gis/sandbox-runner/README.md).

## Prepare data and train

1. Choose an on-demand guide for [object detection](../../skills/skill-geoai-object-detection/SKILL.md), [semantic segmentation](../../skills/skill-geoai-semantic-segmentation/SKILL.md), [bi-temporal change detection](../../skills/skill-geoai-change-detection/SKILL.md), [spatial tabular ML](../../skills/skill-geoai-spatial-machine-learning/SKILL.md) or [hardware and evaluation](../../skills/skill-geoai-hardware-evaluation/SKILL.md). The developer pack admits all five. Profiles expose at most ten model skills.
2. Use `geoai.scaffold_vision` or `geoai.scaffold_tabular` for a reviewable CPU preparation or fitting script. Freeze spatial train, validation and test blocks before tiling or fitting. Keep full scene footprints, CRS, affine transforms and padding for back-projection. The templates use JSON and numeric arrays and avoid `pickle` and `joblib` serialization. Approve the exact CPU script and input assets before running it.
3. For CUDA vision training, select an audited, parameterized YOLO11 detection, PyTorch semantic segmentation or bi-temporal change detection driver and a pinned compatible runtime. Outside verified hardware MIG, arbitrary GPU scripts are disallowed. The standard GPU entry accepts approved driver parameters and artifacts. Hardware advice grants neither a lease nor execution authorization.
4. Use the task-specific `training-monitor` to review progress, metrics and hard faults. It allows at most five read-only AI consultations per task. Apply suggested changes through a separately reviewed run.

See the [GeoAI Lab reference](../../packages/gis/geoai-lab/README.md) for input manifests, driver settings and artifact readback.

## Interpret offline evaluation

The offline evaluator takes trusted publication digests and reads static inline ONNX, named finite `safetensors` or structured JSON. It refuses pickle-based or executable serialization. The evaluator runs in a separate network-disabled CPU image.

- **Object detection.** Static ONNX inspection verifies the inline graph. A CPU inference smoke check requires ONNX Runtime. Labeled geospatial detection scores require frozen test scenes and prediction scoring after back-projection.
- **Segmentation and change detection.** Safetensors readback checks tensor names, offsets, sizes, dtypes and finiteness, and vision validation JSON is checked separately. Model reconstruction and labeled mask scoring require the matching model code and inference dependencies.
- **Spatial tabular ML.** JSON readback checks finite weights, schema and supplied metrics. The constant baseline can run without scikit-learn. Fitting optional scikit-learn estimators requires a provisioned compatible CPU environment. Geographic holdouts and comparison with random cross-validation are needed to assess spatial generalization and leakage.

Stock images have different dependencies. The offline evaluation image supplies ONNX Runtime but lacks the standalone ONNX checker, PyTorch and scikit-learn. Successful smoke or structure checks establish the corresponding readback behavior. Assess predictive quality against separately held-out labeled data.
