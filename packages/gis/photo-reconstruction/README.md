---
description: "Prepare undistorted posed photographs and a sparse COLMAP workspace for MVS."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-reconstruction

English | [中文](README.zh.md)

## Summary

Prepare undistorted posed photographs and a sparse COLMAP workspace for MVS.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional bundle in the DSH Host to register `photo.prepare_mvs`. Configure a canonical writable Session workspace, a separate wheel directory, and approved datasets. Each dataset supplies an ID, source, license, three to six JPEGs and a single COLMAP text model. Pin assets with relative paths under `assets/` and SHA-256 digests. Use distinct flat JPEG basenames matching the model image names. The `model` map has `cameras`, `images` and `points3D` entries, each with the canonical filename and an approved digest. Document the source of the poses and tracks in `modelSource`.

This recipe accepts single-sensor COLMAP text models in a local arbitrary-scale frame. Input cameras use `PINHOLE` or `SIMPLE_RADIAL`. Every input photo must be registered with observations in the supplied model. Camera intrinsics and observations use COLMAP image pixels. World-to-camera poses and XYZ coordinates retain the input gauge.

Run with an approved `dataset_ref` and unused `output_name`. The CPU worker undistorts JPEGs to pinhole cameras with bilinear sampling, zero requested blank margin and a 1,600-pixel maximum side. It remaps sparse observations and preserves points, poses and tracks. The Host verifies the generated model and images, then publishes `images/`, `sparse/`, `summary.json` and `receipt.json` together in `runs/<output_name>/`. The output uses the five-file COLMAP text format. The receipt binds file identities, execution parameters and the source frame.

The worker prefixes each staged filename with `images-` or `sparse-`. The Host requires the exact set of image and model files before restoring the two directories for publication.

Provision the exact CPU PyCOLMAP 4.2.1 and NumPy 2.4.6 wheels listed in `backend-profile.json`, separately from this package. The Host uses Linux x86-64, CPython 3.14, bubblewrap and GNU mv with exclusive rename support. Keep the workspace and wheel directories separate. The backend runs with single-thread intent, a private writable staging area and no network.

The worker requires a monotonic radial model across the stored image. It checks that linked observations in the reopened COLMAP model map back within 0.01 pixel of their original positions. The `evidence` object includes the maximum observed remapping error and the prepared file digests.

## Dev Note

None.

## Model Experience

### Preparation results

#### What the model sees

`photo.prepare_mvs` receives an approved `dataset_ref` and an unused `output_name`. It returns the input and output camera types, image dimensions before and after preparation, downstream validation status, sparse point and track counts, the local frame and product references.

#### Token effect

Tool admission adds a fixed declaration and each run adds a result bounded to six image records. Images and sparse model rows stay in artifacts.

#### KV Cache effect

The declaration and completed tool results enter Session history. The worker performs local CPU processing without making any model request.

## Known Limitations and Deferred Work

- This release prepares an MVS input workspace. Multi-sensor rigs, SfM, bundle adjustment, dense point clouds, depth maps, meshing, texturing and georeferencing require separate validation. The receipt records structural QC and marks independent scientific accuracy as `UNVERIFIED`.
