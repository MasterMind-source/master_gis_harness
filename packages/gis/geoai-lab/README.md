---
description: "Run independently reviewed Python experiments offline and verify their files."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-geoai-lab

English | [中文](README.zh.md)

## Summary

Run one reviewed Python script on CPU in an isolated GIS workspace. The plugin publishes a file manifest and a receipt after checking all output bytes.

## Table of Contents

- [Usage](#usage)
- [Spatial workflows](#spatial-workflows)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The bundle starts disabled. Configure an absolute canonical `workspaceRoot` with existing `assets/` and `runs/` directories, positive integer `inputBytes`, `outputBytes`, `stdoutBytes`, `memoryBytes` and `timeoutMs`. Include source and metadata in the budgets. Use a trusted private workspace and the [sandbox runner](../sandbox-runner/README.md). Install the [Python dependencies](python/requirements.txt) in the CPU image or supply a dedicated, trusted, read-only `depsRoot` outside the workspace for Linux. Never mount secrets or general project trees there.

After a person reviews the exact script, destination and data, the trusted host calls `ctx.get('gisGeoaiReview').approveOnce(session, { expId, script, inputs })`. Each input supplies a relative `assets/` path and lowercase SHA-256 in `sha256`. Use self-contained TIFF, PNG, JPG, CSV, JSON, GeoJSON, NPY or NPZ files. An empty array allows computation without assets. Each review replaces this live Session's pending nonce and credential. Installing a pack, including `gis-pack-workbench-all`, grants no approval.

The reviewer can pass a complete `gis_format_decode` receipt or compact `geotiff`, `geoparquet` or `parquet` reference. A path alone at execution reuses its digest from the review. The host stages the verified SHA-256 and records decoder references in `decodedSources`. Review the selected `image`, optional `memoryTierGiB` (1, 2 or 4) and `stagingBytes` with the script. Parquet inputs use the local pinned `gis-oci-sci:v9` image (`image: sci`), which uses its own Python packages. For a reviewed operator instead of a script, call `gis_extension_run_operator` with its advertised capability tag such as `geoai.lab`.

Call `geoai.run_python` with the same fields, `device` set to `cpu`, and the returned `nonce` and `approval`. A matching credential is consumed before launch, including failed runs. Use a new review for retries. The script sees read-only `/input/assets/`, private `/tmp` and writable `/output`. Network access is disabled. Use only trusted scripts and avoid secrets in tool arguments.

Write flat files such as `/output/eval-predictions.json` and `/output/checkpoints-weights.safetensors`. The host removes the prefixes and publishes under `runs/<expId>/{scripts,config,metrics.jsonl,checkpoints,eval}` with `manifest.json` and `receipt.json`. Each optional metrics line contains exactly a nonnegative integer `step`, identifier `name` and finite numeric `value`. An absent stream gets a completion record. The host verifies hashes and structure. All script-generated values and checkpoints remain untrusted.

## Spatial workflows

Select and separately authorize the GeoAI developer pack to use the planning tools. `geoai.plan_hardware` uses live sandbox observations or an explicit `HardwareProfile` for offline planning. It reports detection, sandbox readiness and isolation tier for CUDA, ROCm, MPS and CPU. The recommendation sets separate CPU and GPU starting points for precision, batch sizes, accumulation, tiles, threads and memory headroom. An arbitrary GPU script is disallowed outside verified hardware MIG. GPU recommendations identify an audited driver requirement. Every CPU script requires per-call review through `geoai.run_python`. For CPU experiments, the hardware plan includes settings for the reviewed runner and the approved `geoai.lab` operator route.

`geoai.scaffold_vision` generates a CPU preparation script and, when a GPU is eligible, parameters for an audited driver. Its JSON input at `assets/vision.json` declares a projected metre `crs` and `scenes`. Each scene supplies an `id`, GDAL-order `affine`, and `rasters` with one numeric NPY asset path or two co-registered paths for change detection. Detection scenes supply `objects` with `label` and source-pixel polygon `geometry` fields. Segmentation and change scenes supply an aligned integer NPY `mask` with `-1` for ignored pixels. Change labels are 0 and 1. The script splits whole-scene footprints before tiling and emits JSON tile windows, label data and QC. The driver manifest includes only training and validation tiles. Detection stitch scores check the label round trip. Driver export parameters support ONNX, named finite safetensors, or JSON metrics only.

`geoai.scaffold_tabular` generates a CPU classification or regression script. Its JSON input at `assets/tabular.json` declares a projected metre `crs` and `samples` with `id`, GeoJSON `geometry` and `properties` for the numeric feature columns and target. Regression targets are finite numbers. Classification targets use nonempty strings or integers consistently. Use the default constant baseline or the optional `scikit-learn` linear estimator when that dependency is present in the CPU environment. Optional `folds` run cross-validation inside the training blocks. Validation and test use frozen separate blocks. The script exports JSON metrics and model parameters, including feature scaling and coefficients for linear models.

Tabular plans also accept GeoParquet with geometry and projected metre CRS metadata, or Parquet with explicit `coordinates.x`, `coordinates.y` and `coordinates.crs`. Supply `id`, feature and target columns. The plan verifies decoder references, selects `sci` for Parquet or scikit-learn, and reports the sandbox fields for review. Its operator route names `gis_extension_run_operator` and the `geoai.tabular_ml` capability tag.

Both scaffolds accept an alternate assets-relative JSON input path and explicit spatial block size, gap and seed. Review the exact script and include the input JSON and all referenced assets in the approved request. The templates cap native threads before loading spatial or ML libraries and write structured JSON artifacts without Python object serialization.

Use `gis_geoai_kit` from the package's `python/` directory or directly in the sandbox. Supply full sample footprints in a common projected metre CRS to `spatial_block_split`. Freeze the plan including quarantine before fitting. Keep the GDAL transform, source window and left, top, right, bottom padding. Project pixel corners by default and select `center=True` consistently for pixel centers.

Edit the guides for [object detection](skills/yolo-object-detection.md), [segmentation](skills/semantic-segmentation.md), [change detection](skills/change-detection.md) and [spatial learning](skills/spatial-machine-learning.md).

## Dev Note

Use the pinned local Fedora CPU image, uv CPython 3.12.13 and cached distributions in `docker/gis-oci-gpu/wheels.txt`. Point `GIS_GPU_SPATIAL` to the CPython 3.12 spatial site-packages. Cache the two PyPI wheels for Ultralytics and Ultralytics THOP under `~/.cache/gis-oci-gpu/v7` or set `GIS_GPU_WHEELHOUSE` to their directory. In `wheels.txt`, SHA-256 values cover whole `.whl` files or the `RECORD` files of extracted uv packages. The offline probe checks CUDA and package versions and initializes YOLO11n from the bundled YAML without downloading weights. From the repository root, run `docker/gis-oci-gpu/build.sh OUTPUT_DIRECTORY` and review and pin the image ID and worker digest.

Use `approvedTrainer` from `./trainer` with a private root, a 0700 UUID v4 experiment directory, the schedule service’s `batches` and monitoring settings. Pin the same `trainerSha256` on the host and in the request. The [driver catalog](src/driver-registry.ts) supplies model identities. A planning result grants no execution permission.

For deterministic CPU training, select `APPROVED_CPU_TRAINER`, the `linear_binary` catalog digest and a positive `cgroupRamBytes`. Set `driver` to the fields `id` (`linear_binary`), `epochs` (1–500) and `trainSha256`. Supply `train.json` as an array of rows with four bounded numeric features and one binary label. The CPU worker emits JSON weights and loss records.

For CUDA vision, pin `reviewedGpu.image` and `reviewedGpu.vision`. Use the [monitored policy and example](tests/vision-smoke.mjs). Copy the scaffold’s `id`, `task`, `framework`, `backbone`, `backend`, physical GPU `uuid`, `precision`, `batchSize`, `gradientAccumulation`, `tileSize`, `seed`, `vramBudgetMiB`, `tileManifest` and `exportFormat` into `driver`. Add `epochs`, the optimizer update limit `maxSteps`, the SHA-256 of `eval/vision-fit.json` in `manifestSha256` and the exact path-to-SHA-256 map `assetSha256` for its training and validation NPY assets. Stage those files under the experiment directory. The supervisor rejects additional paths and mounts only private copies. The requested soft budget must fit `nvmlLimitBytes` and is capped by live free memory.

Use one or three channels per acquisition. The worker scales unsigned 8-bit samples to [0, 1]. `yolo11` uses class `0` polygons. `pytorch_segmentation` and `pytorch_change_detection` use binary masks with -1 ignored. Change detection needs two aligned acquisitions. Their validation average precision groups foreground scores into 256 bins. Detection uses box mAP across IoU thresholds 0.50 through 0.95. Training starts from random weights. Missing dependencies return `BACKEND_UNAVAILABLE` with runtime evidence in the error cause.

Explicit drivers write `published/manifest.json` with file sizes and SHA-256 digests. The local `gis.receipt.v2` receipt binds the verified file count to that manifest digest. Keep this trainer evidence separate from Session tool receipts. Vision exports named finite safetensors, self-contained opset 17 ONNX checked against ONNX Runtime, or JSON metrics only.

Omitting `driver` preserves the image’s fixed GPU entries. The default FP32 linear classifier reads `train.json` and runs 20 epochs. For independent scoring, the [supervisor](../sandbox-runner/host/gpu.py) function `evaluate` gives a separate CPU container only held-out rows and one safetensors tensor.

For static readback, call `evaluatePublishedArtifact` from the `/trainer` entry and pass the task, a trusted publication root and independently retained SHA-256 references for the model and optional tabular metrics. The offline evaluator inspects inline ONNX and reports CPU inference on a zero input when ONNX Runtime is present. It verifies safetensors names, dtypes, dimensions and finiteness. It also checks vision validation JSON. For tabular models it verifies the parameter schema, predicts on an all-ones vector and checks supplied spatial CV folds and holdout metrics. Task accuracy requires separate labeled evaluation.

For detection, pin the host image to `reviewedGpu.image` and both worker digests to `reviewedGpu.yolo_detect`. Prepare separate flat `train/` and `val/` directories under the private 0700 UUID v4 directory. Each split holds up to 256 square RGB PNGs and 512 MiB total. Use stems of 1–96 ASCII letters, digits, underscores or hyphens. Pair each image with a matching `.txt` containing one `0 cx cy w h` per object normalized to the padded size. Keep empty label files. In filename order concatenate each filename, NUL, lowercase hexadecimal file SHA-256 and LF. Hash the concatenation with SHA-256 and freeze each split digest independently on the host.

Set `detection` fields `size` (128, 256, 512, 640 or 1024), `epochs` (1–500), `confidence` (0.001–1), `trainSha256`, `valSha256` and `pretrained`. Pass `false` explicitly for bundled YAML initialization. To reuse the backbone pass an approved YOLO11n state dictionary SHA-256. The host root's `pretrained/yolo11n.safetensors` must match the directory’s sole `.json` record with `sha256`, HTTPS source `url` and `license`. The operator independently approves an array of records in the GPU runtime root’s `backbones.json`. Downloads and pickle are disabled.

The trainer processes one image per step and selects the latest epoch tied for best validation tile mAP@0.50:0.95. Retain the `published/result.json` digests for `best.safetensors`, static opset 17 `best.onnx` and `metrics.jsonl`. Select confidence on validation only. Call `gpu.evaluate_yolo(model, model_sha256, test, test_sha256, confidence)` as in the [smoke fixture](tests/yolo_smoke.py). The independent CPU image mounts only verified ONNX and a frozen test directory read-only. Stitching uses the top 300 candidates per tile by score.

The test directory holds one scene's PNG tiles, original source pixel polygons in `truth.json` (string label `0`, score 1) and `scene.json`. Supply GDAL-order `affine`, integer projected metre `epsg` and a `tiles` array. Each tile supplies `file,col,row,width,height,padding_trbl` with valid dimensions and top, right, bottom, left padding. Scoring reports maximum control error separately from same-class IoU ≥ 0.50 center errors and both mAP values. No matches produce null center errors and a `BLOCKED` accuracy verdict.

Run the package's `bundle` before `node --test tests/native.test.mjs`. Set `GEOAI_TEST_DEPS` to the isolated CPU dependency tree when needed. Run `PYTHONPATH=python python3 -B -m unittest discover -s tests -v` with the Python dependencies and GDAL bindings for independent controls.

## Model Experience

### Offline Python experiments

#### What the model sees

The tool returns a `gis.receipt.v2` manifest reference, verified file count and delivery card. Script stdout stays out of the result. The guides return a structured placement recommendation or experiment plan. A scaffold includes a reviewable CPU Python script, spatial split settings, task metrics and the matching on-demand Skill name.

#### Token effect

Each call includes source and input hashes. Keep the script focused on one experiment.

#### KV Cache effect

The tool definition joins the enabled tool set. Each review uses a fresh nonce.

## Known Limitations and Deferred Work

- Inspect the workspace and runtime after uncertain publication or cleanup before reloading. Existing destinations are never replaced. Linux process address limits do not enforce aggregate tree memory or disk quotas.
- The separate `./trainer` interface describes `APPROVED_TRAINER_SOFT_BUDGET`. Free GPU code returns `BLOCKED_NO_HW_VRAM_ISOLATION`. The CPU tool does not train on GPU or load model weights.
- Stitch one source grid at a time. Inspect shared-edge joins between touching objects. The kit scorer accepts JSON detections only and uses 101 recall levels per ground-truth class. Score each source separately and disclose the aggregation method.
