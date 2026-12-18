---
description: "Build a CPU COLMAP match database from approved images and fixed PINHOLE intrinsics."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-colmap

English | [中文](README.zh.md)

## Summary

Build a CPU COLMAP match database from approved images and fixed PINHOLE intrinsics.

## Table of Contents

- [Usage](#usage)
- [Deployment](#deployment)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Use `ext.colmap.match_database` to extract SIFT features, match image pairs and verify geometry with COLMAP 4.2.1 on CPU. The optional bundle starts disabled.

## Deployment

Set `workspaceRoot` to the exact Session workspace and `runtimeRoot` to a separate directory holding the two wheels pinned by the packaged backend profile. The Linux x86-64 variant requires CPython 3.14, bubblewrap, GNU Coreutils and the local managed subprocess runtime. Provide a `datasets` entry with an ID, source, license, one PINHOLE camera and two to six distinct JPEGs. Each image has an `assets/`-relative path and lowercase SHA-256. The shared camera uses original integer pixel dimensions and explicit `fx`, `fy`, `cx`, `cy` in pixels. The worker verifies the pinned wheels before import and runs without network access. The operator provisions the wheels separately under their respective licenses.

## Interaction details

Supply the operator-approved `dataset_ref` and an unused `output_name` under the Session's existing `runs/` directory. The tool runs one bounded foreground call and publishes `matches.db`, `summary.json` and `receipt.json` as one directory. The result gives the image and match counts and output references. It leaves the database and detailed evidence in the workspace. Missing authorization, changed inputs and absence of a verified pair return errors before publication. The receipt records the input and output hashes and the actual backend. The published database has an empty pose-prior table.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `ext.colmap.match_database`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The recipe tests structural consistency and reports scientific quality as unverified. Camera calibration, sparse and dense reconstruction, GPU variants, background jobs and other camera models require separate validation. This bounded recipe accepts sets with one shared PINHOLE camera.
