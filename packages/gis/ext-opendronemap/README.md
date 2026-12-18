---
description: "Inspect approved JPEG datasets with an isolated OpenDroneMap CLI stage."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-opendronemap

English | [中文](README.zh.md)

## Summary

Inspect approved JPEG datasets with an isolated OpenDroneMap CLI stage.

## Table of Contents

- [Usage](#usage)
- [Deployment and contract](#deployment-and-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`ext.opendronemap.inspect_dataset` executes the fixed ODM 3.6.2 `dataset` stage. It reports exactly the approved JPEGs accepted by ODM, their raster dimensions and a receipt. The bundle entry starts disabled.

## Deployment and contract

Provision the linux/amd64 OpenDroneMap OCI image pinned by `lib/backend-profile.json`. Fetch it by digest, verify the OCI layout and unpack it rootlessly with an OCI unpacker such as umoci. In a trusted DSH profile, set `runtimeRoot` to the resulting rootfs, outside the writable Session `workspaceRoot`. The bundle checks the version and designated upstream runtime files against the pinned profile before execution. The native subprocess runtime and bubblewrap provide an isolated read-only root filesystem, a private network namespace and sized temporary mounts. Keep both `usr` and `code` from the same verified image so the virtual environment uses its matching interpreter.

Register approved `datasets` with a unique `id`, a `source`, a `license` and three to twelve `images` with workspace-relative `assets/` paths and SHA-256 values. The operator grants access through this configuration. The tool accepts `dataset_ref` and an unused `output_name`, with an existing `runs/` directory. The worker sees private read-only snapshots under generated names. It checks JPEG decoding and dimensions, then compares them to ODM's dataset inventory.

Each image is limited to 8 MiB and 24 million pixels. The whole dataset is limited to 48 MiB and 120 million pixels. The worker uses one configured ODM worker thread, a 16 MiB project tmpfs, a 48 MiB scratch tmpfs, and per-process address-space, CPU and file-size limits. The wall-clock `timeoutMs` defaults to 15,000 and accepts 1,000–30,000. The host runs one inspection at a time and waits for the isolated process to exit on cancellation.

The `dataset.json` inventory and `receipt.json` publish together below `runs/<output_name>/`. The receipt includes the input hashes, backend digest and output hash. Published records exclude EXIF and coordinates. When cancellation arrives during successful publication, the tool reports `OUTPUT_COMMITTED` with the receipt reference.

Supply optional `expected_inputs` with the complete set of Session-relative JPEG paths and lowercase SHA-256 digests from screening. The order is immaterial. A mismatch returns `INPUT_SELECTION_MISMATCH` before reading images or creating outputs. The tool still reads only the approved files and records their verified hashes in the receipt.

## Dev Note

None.

## Model Experience

### ODM dataset inspection

#### What the model sees

`ext.opendronemap.inspect_dataset` — The result contains the dataset ID, accepted image count, total pixels and references to the inventory and receipt.

#### Token effect

The tool response has constant size apart from the lengths of numeric values and references.

#### KV Cache effect

The inspection uses ordinary Session history and introduces no cache settings.

## Known Limitations and Deferred Work

- The current recipe stops at dataset ingestion. Georeferencing, GCP handling, overlap assessment, reconstruction, orthophotos, DSMs, point clouds and asynchronous job persistence are deferred. A readable image set establishes dataset ingestion only. Scientific validation remains unverified. OpenDroneMap runs from a separate AGPL-3.0-only image.
