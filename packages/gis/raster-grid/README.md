---
description: "Exact reference-grid comparison, clipping and bounded GDAL warp with readback receipts."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-grid

English | [中文](README.zh.md)

## Summary

This optional native bundle owns `raster.clip_by_polygon`, `raster.prepare_pair` and `raster.warp_to_grid`. It compares grids and uses system GDAL for clipping, reprojection, resampling and pixel alignment to a reference template. For template operations the reference owns the exact CRS, dimensions and affine. Outputs include a GeoTIFF, QC counts and a hash manifest. Grid alignment does not certify image content registration, radiometry or science.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The [bundle patch](cordis.patch.yml) is disabled by default. The [profile example](examples/profile.json) selects this package; an administrator must configure and enable the entry. It requires the native tools service and local subprocess provider. See [runtime deployment requirements](RUNTIME.md) for the explicit system GDAL exception, ABI and licensing obligations.

All settings are explicit: `python` is an absolute deployed Python interpreter; `trustedRoots` contains canonical absolute authorized roots. Positive finite integer budgets are `maxFileBytes` (at most 536870912 per input/output image), `maxCells` (at most 100000000 width × height × bands), `maxBands` (at most 32), `maxTempBytes` (at most 4294967296), `memoryBytes` (268435456–4294967296 worker address space), `warpMemoryBytes` (1048576–268435456, at most one quarter of memoryBytes), and `timeoutMs` (at most 180000). `gridTolerancePixels` is a finite comparison tolerance in [0, 0.000001] reference pixels. Newly warped outputs are checked against the template with zero tolerance. Temporary byte admission reserves snapshot bytes, coverage masks, three output sizes and metadata overhead; the worker also caps individual file writes. One plugin instance accepts one operation at a time.

Inputs are Session-relative `.tif`, `.tiff` or standard ENVI `.dat` with same-stem `.hdr`. Reads and writes must fall in both Session cwd and a trusted root. Absolute paths, URI/VSI, traversal, empty/dot components, backslashes, NUL, pipes, symlinks and hard-linked sources are refused. Output is a new relative directory with an existing authorized parent. Existing destinations are never overwritten, including at the atomic publication race. Sources remain unchanged. External mask/PAM sidecars are rejected; other external sidecars are ignored. Alpha and palette/RGB inputs are rejected. Pair and warp require north-up grids without internal masks. All operations require georeferenced scalar bands of a uniform supported datatype and common NoData are supported. Missing CRS or transform fails.

`raster.clip_by_polygon` accepts `{"input":"scene.tif","polygon":"area.gpkg","output":"clip","writeMask":true}`. Supply a closed, checkpointed, single-layer GeoPackage with valid nonempty Polygon or MultiPolygon features in the raster CRS. Pixel centers inside any feature count, excluding its holes. All bands retain the full source grid by default. Only `cropToBounds: true` rounds bounds outward to whole pixels and intersects them with the grid. No resampling occurs. An empty center intersection fails.

`image.tif` preserves source NoData and shared internal mask semantics. Without NoData, an optional `sentinel` must be exactly representable and absent from all valid source bands. Without either, an internal mask marks validity, exterior pixels are zero-filled and a separate `mask.tif` is mandatory. Otherwise only `writeMask: true` writes that file. This Byte mask marks geometry alone, with 1 inside (including missing data) and 0 outside or in holes. Read `qc.coveredPixelCenters` and `qc.validPixelsPerBand` separately.

`raster.prepare_pair` preserves the limited pair semantics: `{ "reference": "reference.tif", "target": "target.tif", "output": "pair-001", "mode": "check", "resampling": "nearest", "dataKind": "continuous" }`. `check` rejects unequal grids. `align` can warp same-CRS inputs only when target fully covers the reference outer extent and band count, datatype and NoData agree. Already aligned pairs create QC/manifest receipts without copying or resampling imagery. Comparison tolerance measures affine differences in reference pixel units; it is not a positional accuracy claim.

`raster.warp_to_grid` accepts `{ "reference": "template.tif", "input": "scene.tif", "output": "warp-001", "resampling": "bilinear", "dataKind": "continuous", "coverage": "require-full" }`. This separate Tool permits cross-CRS reprojection, clipping and resolution/origin changes. `require-full` requires geometric coverage at every template pixel center. `allow-partial-nodata` permits uncovered centers only when the source declares NoData; all uncovered cells initialize to that NoData. Coverage is geometric and separate from actual valid counts. Categories permit nearest only; continuous values require explicit nearest or bilinear. Source band count, supported datatype, NoData, description, unit, scale and offset are retained. NoData metadata is not a cloud/quality mask.

A successful result contains input raster descriptors and SHA-256 identities, optional prepared descriptor, per-band valid counts, geometric coverage, backend versions, exact output grid, output image hash, warning states and paths to `qc.json`/`manifest.json`. The authenticated Session and Tool call identity are stored in the manifest. Input descriptors retain raster-io field semantics; `raster.inspect` remains owned solely by raster-io. Output image readback decodes all pixel windows; descriptor probe warnings refer only to the descriptor operation. The renderer emits the structured receipt as JSON text.

Errors carry stable prefixes such as `GRID_MISMATCH`, `CRS_MISMATCH_UNSUPPORTED`, `PARTIAL_COVERAGE_UNSUPPORTED`, `NODATA_REQUIRED`, `EXPLICIT_MASK_WARP_UNSUPPORTED`, `OUTPUT_EXISTS`, `CHANGED`, `CANCELLED`, `TIMEOUT` and `PUBLICATION_UNKNOWN`. Errors never constitute success. Cancellation/disposal await true process exit. Interruption near the publication commit can leave a complete published directory while the Tool returns an interruption; inspect its manifest and hashes before retrying. Never overwrite or blindly repeat an uncertain operation.

Raster arguments `input`, `target` and `reference` may receive a relative raster path, the complete `gis_format_decode` result, or a reference with `artifact_kind: "geotiff"` and `path` plus `sha256` (or a single `files[0]`). Publish the decoded raster with a `.tif` or `.tiff` extension. The worker checks the supplied digest against its source snapshot and records verified references and any supplied `source_metadata` in `decodedSources`. Wrong artifact kinds and digest mismatches fail the operation.

Optional `memoryTierGiB` selects 1, 2 or 4 GiB for sandbox admission within `memoryBytes`. Optional `stagingBytes` sets the sandbox scratch quota independently of application budgets.

<a id="understand-the-implementation"></a>

## Understand the implementation

The native function plugin registers through effect-owned ToolsService contributions and uses the existing local subprocess provider. Python workers hold Linux no-follow file descriptors, create private snapshots, constrain allowed GDAL drivers and disable network sockets before opening datasets. Source paths, identity and bytes are checked again before publication. Linux `renameat2(RENAME_NOREPLACE)` publishes the verified directory on the destination filesystem. Failed uncommitted staging is removed. The backend resolves the shared `@deepseek-ai/dsh-raster-runtime` package at runtime, so this Plugin has no dependency on raster-io or another GIS Plugin.

Check GeoTIFF output against analytic pixel values independent of GDAL Warp. The sample directory `tests/data/public` records public GDAL sources, licenses and digests.

<a id="model-experience"></a>

## Dev Note

None.

## Workflow execution

The raster-grid worker requests one CPU thread. The workflow declarations in package.json distinguish a pair receipt from the raster produced by warp or polygon clipping.

## Model Experience

### Grid preparation and polygon clipping

#### What the model sees

`raster.prepare_pair`, `raster.warp_to_grid` and `raster.clip_by_polygon` return JSON receipts with paths, hashes and counts. Geometric coverage does not certify registration, radiometry or scientific validity.

#### Token effect

Tool definitions add fixed tokens. Receipt length varies with bands and metadata and excludes pixel arrays.

#### KV Cache effect

Schemas remain stable while mounted. Each receipt enters history without changing cache policy.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Linux is the supported target; Windows is UNVERIFIED. Pair and warp refuse rotations. GCP/RPC/geolocation arrays, explicit mask warping, palette/RGB/alpha, mixed-band types/NoData, complex/int64 types and arbitrary GDAL options are refused. Local filesystem atomic rename semantics are required; hostile same-UID races and network filesystem guarantees are not certified. No datum-grid downloading occurs and deployment must provide any required PROJ resources. Independent real DEM/business evaluation, scientific validation, PluginManager installation/restart and HMR remain unverified. Runtime dependency license/CVE review and redistribution approval belong to deployment; the package does not bundle a complete GIS stack.
