---
description: "Match an approved pair of JPEGs using CPU SIFT and homography verification."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-solver

English | [中文](README.zh.md)

## Summary

Match an approved pair of JPEGs using CPU SIFT and homography verification.

## Table of Contents

- [Usage](#usage)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

The optional bundle exposes the native DSH Tool `photo.match_features`. An operator configures a canonical Session workspace and an independent pinned wheel directory, then approves ordered JPEG pairs by relative path and SHA-256. The Tool accepts `dataset_ref`, an unused `output_name` under `runs/`, and `geometry_model: HOMOGRAPHY`. Both source paths must resolve to regular read-only inputs in the authorized workspace.

The Linux x86-64 CPU backend uses CPython 3.14, Bubblewrap, OpenCV headless 4.13.0 and NumPy 2.4.6. Provision the pinned wheel filenames and hashes from the distributed backend profile before enabling the bundle. The worker uses isolated read-only input copies, one thread, no network, and bounded JPEG pixels, features, memory, CPU time and wall time.

The fixed recipe uses SIFT, mutual BF/L2 ratio filtering at 0.75, and homography RANSAC with a three-pixel threshold. Retained candidates satisfy forward and inverse residual limits, at least 16 inliers and at least four occupied cells in each 4×4 image grid. Feature extraction reduces the longest side to at most 2,000 pixels when needed, then maps the pixel centers back to the original JPEG before geometric estimation. Coordinates are x right and y down from the stored JPEG raster's top-left, in pixels. EXIF orientation is ignored. A successful run publishes `tie-points.csv`, `summary.json` and `receipt.json` as one exclusive directory. Stable CSV columns identify the corresponding feature indices, coordinates and errors. The receipt identifies sources, tool and call, backend and wheel digests, settings, coverage and produced bytes.

## Interaction details

The model selects only an operator-approved pair and an unused output name. It receives a bounded summary with counts, residuals, coverage and product references. Source image bytes stay outside the prompt.

The worker recomputes forward and inverse transfers from the reopened CSV coordinates. The `evidence` object binds the checked row count and the 95th-percentile symmetric transfer error to the CSV digest.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `photo.match_features`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The recipe checks a local single homography. Terrain relief, wide baselines, repeated patterns, occlusion and rolling shutter can affect the fit. The receipt preserves scientific validation as `UNVERIFIED`. Fundamental and essential geometry, multi-view tracks, triangulation, camera pose recovery, bundle adjustment and surveying accuracy are beyond this recipe's scope.
