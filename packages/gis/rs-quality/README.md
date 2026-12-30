---
description: "Write numeric validity and separately declared QA states for same-grid GeoTIFFs."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-quality

English | [中文](README.zh.md)

## Summary

Write numeric validity and separately declared QA states for same-grid GeoTIFFs.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle with a canonical writable Session workspace and an asset list. Each asset provides its path under `assets/`, `data/` or `runs/`, SHA-256, source, and license. Set `qaSource` to the approved label for a QA asset and omit it for a numeric input.

Call `raster.quality_mask` with `input`, a new `output` directory such as `runs/qa`, and one to eight distinct one-based `bands`. The optional `qaMask`, `qaEncoding`, and `qaSource` are supplied together. Copy the exact label paired with the mask path in the `qaSource` parameter description and `1_INCLUDE_0_EXCLUDE_255_UNKNOWN`.

The input format is self-contained classic GeoTIFF on a declared north-up projected metre grid. The QA asset is a same-grid single Byte band containing exactly 1 for include, 0 for exclude, and 255 for unknown. Its NoData is absent or 255. Input dimensions are bounded at 2048 pixels per axis, selected pixels at 8 Mi band-pixels, and each file at 48 MiB.

`numeric-valid.tif` contains one Byte band per requested input band in supplied order. Value 1 requires finite, non-NoData, unmasked samples. The receipt counts invalid causes once, in the order NoData, nonfinite, internal mask. `quality-state.tif` contains a separate Byte band with the declared QA values and NoData 255. Its values include 255 everywhere when QA is absent. Counts cover the complete quality grid and, for each source band, numeric validity and QA among numerically valid pixels. Each result includes `summary.json` and a versioned `receipt.json` with input and output identities.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. The namespace worker reads approved file snapshots. It verifies both GeoTIFFs before the host publishes the directory. Errors identify authorization, unsupported grids, invalid QA, or missing assets. On `CANCELLED` the worker stopped before publication. `OUTCOME_UNKNOWN` calls for workspace inspection before retry.

Use a workspace-relative path, a full `gis_format_decode` receipt, or a compact GeoTIFF reference in `input` and `qaMask`. A compact reference carries `artifact_kind: "geotiff"` and one `path`/`sha256` pair, either directly or in `files[0]`. The recipe verifies the file digest before using it and records the verified reference and decoder metadata in `decodedSources`. Existing data approvals and scientific input requirements apply. Deployment config can set `memoryTierGiB` to 1, 2 or 4 and `stagingBytes` to a positive integer for the sandbox runner.

For a custom QA operator, call `gis_extension_run_operator` with `capability_tag: "rs.quality"` to select a unique approved operator. When choosing an approved `extension_id` for this tag, omit `capability_tag`. Pass `snapshot_id` to pin the version, map the decoded artifact paths to aliases in `inputs`, and supply algorithm settings in `params`.

## Dev Note

None.

## Workflow execution

The mask worker requests one CPU thread. Its summary records the path, byte length and SHA-256 of each checked mask for the workbench receipt.

## Model Experience

### Numeric validity and declared quality

#### What the model sees

`raster.quality_mask` returns the grid, distinct finite and quality counts, quality evidence, and references to both masks and the receipt.

#### Token effect

Registration adds a fixed tool declaration. Results grow with the requested band count. Pixel arrays stay in GeoTIFF files.

#### KV Cache effect

Tool summaries append to Session history. The isolated worker uses local file inputs.

## Known Limitations and Deferred Work

- Product-specific bit decoding, cloud detection, radiometric calibration, external masks, alpha-band validity, rotated and geographic grids, and independent science validation are outside the supported scope. The tool preserves the declared grid and quality states.
