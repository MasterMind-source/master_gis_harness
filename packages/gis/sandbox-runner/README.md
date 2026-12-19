---
description: "Run isolated GIS computations and publish verified files without overwriting an existing destination."
kind: package-library
---

# @deepseek-ai/dsh-gis-sandbox-runner

English | [中文](README.zh.md)

## Summary

GIS adapters use `withSandbox` to compute from private snapshots. The host verifies source identity, artifact hashes and adapter readback before publication. An existing destination remains intact.

## Table of Contents

- [Usage](#usage)
- [Data integrity](#data-integrity)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

On a single-GPU Linux host, `superviseGpu` starts the [fixed trainer supervisor](host/gpu.py) with a local image ID and trainer SHA-256 pinned in both the supervisor and [GeoAI trainer](../geoai-lab/README.md#dev-note). The detection evaluator uses a separate pinned CPU image and returns JSON over stdout. Only GPU 0 is exposed. The read-only offline container has equal memory and memory-plus-swap limits and a 64-process limit. Monitor loss leaves a quarantine marker under `/var/tmp/gis-oci-gpu-0`. After inspecting and cleaning the associated container and confirming NVML context release, an operator can run `python3 -IB host/gpu.py --operator-unlock` to recheck the device and containers before reuse.

`withSandbox(spec, signal, inspect)` holds a transaction for one trusted GIS adapter. The adapter authorizes a canonical workspace, supplies the packaged Python worker, relative source names, byte budgets, a combined cancellation and deadline signal, and the complete expected output set. A missing destination permits probes and in-memory results only. The host needs Python 3.13+ with SQLite. Set `GIS_HOST_PYTHON` to override the system interpreter.

`GIS_SANDBOX_MODE` selects `L1_BWRAP` on Linux by default and `L1_OCI` elsewhere. OCI uses `GIS_OCI_ENGINE=docker` or `podman` with locally provisioned images. The default image is `gis-oci-cpu:v7`. SAGA uses `gis-oci-saga:v7`. Keep approved runtime trees separate from workspaces. Linux binds them read-only at adapter-specific paths. OCI requires those resources inside the image. The helper verifies exit and removes the network-isolated container before returning worker output. OCI workers for `time-cube`, `stat-pattern` and `stat-regression` use separate interpreters at `/opt/venvs/<package>/bin/python3`. A missing environment fails the task.

On Linux, wheel deployments use the packaged profile’s `privateTmpBytes` limit for extraction. The ODM deployment mounts the approved image’s `usr`, `code`, `etc/alternatives` and `etc/fonts` trees read-only and limits `/tmp` and `/tmp/datasets` separately. Invalid limits or linked runtime directories prevent startup.

Use `runStaged` for an adapter's private dataset directory and `publishArtifacts` for its verified final group. Use `withWorkspace` for workers that expect a JSON job file. Declare the input fields and destination. The consumer reconstructs relative paths in disposable storage and exports only the designated result. A second read-only run verifies the staged files before publication.

For network construction, `runStaged` includes the packaged `graph-contract.json` in the hashed worker files. Both the startup probe and the computation require this file.

The 3D conversion probe and worker require the packaged and hash-checked `model-contract.json`. For host-generated directory publications, `publishArtifacts` accepts one subdirectory level for files such as scene resources. The helper pins each directory and verifies the complete file list, bytes and identities before exclusive publication. Worker outputs still require single filenames.

Read frozen inputs through `job.input`, add generated data with `job.prepare`, then call `job.run(request)`. Workers receive JSON on stdin and see read-only `/app` and `/input`, private `/tmp` and empty `/output`. A later run sees the original output read-only for independent checks. Verify the response and use `job.artifact` for host-generated reports. Returning from the callback authorizes the final checks and exclusive same-volume rename. Throw to veto publication.

## Data integrity

The helper pins directory components, rejects links and special files, checks source identity, modification time and either Windows creation time or POSIX status change time, streams SHA-256 and binds Shapefile sidecars. A GeoPackage always goes through SQLite online backup. `sourceSha256` identifies the original file and `sha256` identifies the consumed snapshot, which includes committed WAL data. Only private copies of at least 16 MiB can share storage by digest within the transaction. The consumer verifies the frozen manifest and hashes before invoking the worker.

For archives and signed file references, `exactBytes` rejects a live journal or WAL and verifies the original bytes again after SQLite validation. An authorized catalog can set `sourceRoot` separately from the publication root.

Cancellation, deadlines, worker failure, OCI OOM and rejected QC discard staging before the commit decision. Once the exclusive rename begins the caller waits for settlement. On `CLEANUP_FAILED`, `PUBLICATION_UNKNOWN` or `OUTCOME_UNKNOWN`, inspect the destination, staging ownership and container state before retrying.

## Dev Note

Run `node scripts/verify-gis-sandbox-adoption.ts` at the repository root to check production entry points, worker commands, dependencies and project references. The checker needs Node 24, TypeScript and Python 3.

The [pilot tests](tests/pilots.test.mjs) use the same approved QGIS and PDAL binaries in both modes. Keep their hashes and the spectral runtime versions aligned with the deployed image.

## Model Experience

### Adapter execution

#### What the model sees

The model sees the adapter’s tool and receipt. For example, the coordinate adapter reports the verified output of `vector.reproject` after `withSandbox` publishes the GeoPackage.

#### Token effect

The runner adds no prompt or tool declaration.

#### KV Cache effect

The runner adds no model input.

## Known Limitations and Deferred Work

- Use a trusted host, local container engine and private workspace supporting reliable inode metadata and atomic no-replace rename. Protect the helper and its staging directories from same-user tampering. Either surviving host process can clean up after loss of its peer. A machine-wide outage requires inspection of abandoned task directories and containers before restart. Windows and macOS need separate platform verification.
