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

Call `geoai.run_python` with the same fields, `device` set to `cpu`, and the returned `nonce` and `approval`. A matching credential is consumed before launch, including failed runs. Use a new review for retries. The script sees read-only `/input/assets/`, private `/tmp` and writable `/output`. Network access is disabled. Use only trusted scripts and avoid secrets in tool arguments.

Write flat files such as `/output/eval-predictions.json` and `/output/checkpoints-weights.safetensors`. The host removes the prefixes and publishes under `runs/<expId>/{scripts,config,metrics.jsonl,checkpoints,eval}` with `manifest.json` and `receipt.json`. Each optional metrics line contains exactly a nonnegative integer `step`, identifier `name` and finite numeric `value`. An absent stream gets a completion record. The host verifies hashes and structure. All script-generated values and checkpoints remain untrusted.

## Spatial workflows

Use `gis_geoai_kit` from the package's `python/` directory or directly in the sandbox. Supply full sample footprints in a common projected metre CRS to `spatial_block_split`. Freeze the plan including quarantine before fitting. Keep the GDAL transform, source window and left, top, right, bottom padding. Project pixel corners by default and select `center=True` consistently for pixel centers.

Edit the guides for [object detection](skills/yolo-object-detection.md), [segmentation](skills/semantic-segmentation.md), [change detection](skills/change-detection.md) and [spatial learning](skills/spatial-machine-learning.md).

## Dev Note

Use the pinned local Fedora CPU image, uv CPython 3.12.13 and cached distributions in `docker/gis-oci-gpu/wheels.txt`. Point `GIS_GPU_SPATIAL` to the CPython 3.12 spatial site-packages. Cache the two PyPI wheels for Ultralytics and Ultralytics THOP under `~/.cache/gis-oci-gpu/v7` or set `GIS_GPU_WHEELHOUSE` to their directory. In `wheels.txt`, SHA-256 values cover whole `.whl` files or the `RECORD` files of extracted uv packages. The offline probe checks CUDA and package versions and initializes YOLO11n from the bundled YAML without downloading weights. From the repository root, run `docker/gis-oci-gpu/build.sh OUTPUT_DIRECTORY` and review and pin the image ID and worker digest.

Supply the schedule service’s `batches`, monitoring settings and a private root to `approvedTrainer` from `./trainer`. The default linear task uses a private 0700 UUID v4 directory with `train.json`, a JSON array of rows containing four numeric features and one binary label. The fixed FP32 linear classifier runs 20 epochs and publishes `published/` only after context release and memory recovery. The soft VRAM limit is the minimum of the configured cap, 7680 MiB and free memory minus 512 MiB. For independent scoring, the [supervisor](../sandbox-runner/host/gpu.py) function `evaluate` gives a separate CPU container only held-out rows and one safetensors tensor.

For detection, pin the host image to `reviewedGpu.image` and both worker digests to `reviewedGpu.yolo_detect`. Prepare separate flat `train/` and `val/` directories under the private 0700 UUID v4 directory. Each split holds up to 256 square RGB PNGs and 512 MiB total. Use stems of 1–96 ASCII letters, digits, underscores or hyphens. Pair each image with a matching `.txt` containing one `0 cx cy w h` per object normalized to the padded size. Keep empty label files. In filename order concatenate each filename, NUL, lowercase hexadecimal file SHA-256 and LF. Hash the concatenation with SHA-256 and freeze each split digest independently on the host.

Set `detection` fields `size` (128, 256, 512, 640 or 1024), `epochs` (1–500), `confidence` (0.001–1), `trainSha256`, `valSha256` and `pretrained`. Pass `false` explicitly for bundled YAML initialization. To reuse the backbone pass an approved YOLO11n state dictionary SHA-256. The host root's `pretrained/yolo11n.safetensors` must match the directory’s sole `.json` record with `sha256`, HTTPS source `url` and `license`. The operator independently approves an array of records in `/var/tmp/gis-oci-gpu-0/backbones.json`. Downloads and pickle are disabled.

The trainer processes one image per step and selects the latest epoch tied for best validation tile mAP@0.50:0.95. Retain the `published/result.json` digests for `best.safetensors`, static opset 17 `best.onnx` and `metrics.jsonl`. Select confidence on validation only. Call `gpu.evaluate_yolo(model, model_sha256, test, test_sha256, confidence)` as in the [smoke fixture](tests/yolo_smoke.py). The independent CPU image mounts only verified ONNX and a frozen test directory read-only. Stitching uses the top 300 candidates per tile by score.

The test directory holds one scene's PNG tiles, original source pixel polygons in `truth.json` (string label `0`, score 1) and `scene.json`. Supply GDAL-order `affine`, integer projected metre `epsg` and a `tiles` array. Each tile supplies `file,col,row,width,height,padding_trbl` with valid dimensions and top, right, bottom, left padding. Scoring reports maximum control error separately from same-class IoU ≥ 0.50 center errors and both mAP values. No matches produce null center errors and a `BLOCKED` accuracy verdict.

Run the package's `bundle` before `node --test tests/native.test.mjs`. Set `GEOAI_TEST_DEPS` to the isolated CPU dependency tree when needed. Run `PYTHONPATH=python python3 -B -m unittest discover -s tests -v` with the Python dependencies and GDAL bindings for independent controls.

## Model Experience

### Offline Python experiments

#### What the model sees

The tool returns a `gis.receipt.v2` manifest reference, verified file count and delivery card. Script stdout stays out of the result.

#### Token effect

Each call includes source and input hashes. Keep the script focused on one experiment.

#### KV Cache effect

The tool definition joins the enabled tool set. Each review uses a fresh nonce.

## Known Limitations and Deferred Work

- Inspect the workspace and runtime after uncertain publication or cleanup before reloading. Existing destinations are never replaced. Linux process address limits do not enforce aggregate tree memory or disk quotas.
- The separate `./trainer` interface describes `APPROVED_TRAINER_SOFT_BUDGET`. Free GPU code returns `BLOCKED_NO_HW_VRAM_ISOLATION`. The CPU tool does not train on GPU or load model weights.
- Stitch one source grid at a time. Inspect shared-edge joins between touching objects. The kit scorer accepts JSON detections only and uses 101 recall levels per ground-truth class. Score each source separately and disclose the aggregation method.
