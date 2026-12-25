---
description: "Measure 3D distance between approved WKT Point Z objects using SFCGAL."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-analysis

English | [中文](README.zh.md)

## Summary

Measure 3D distance between approved WKT Point Z objects using SFCGAL.

## Table of Contents

- [Usage](#usage)
- [Deployment and contract](#deployment-and-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`three_d.analyze` 0.1.0 exposes `distance_3d` for two registered `POINT Z (x y z)` WKT assets. Each contains a single finite point in the same registered local XYZ frame, in metres, with a named vertical reference. The tool measures Euclidean distance in model coordinates. Survey and real-world accuracy remain unverified.

## Deployment and contract

Enable the default-disabled bundle entry in a trusted DSH profile. Supply an absolute `workspaceRoot`, a separate absolute `runtimeRoot`, the registered `frames` and `datasets`, and optionally `timeoutMs` (500–10,000, default 5,000). Register each frame with `id`, `verticalReference` and `source`. Register each dataset with `id`, its workspace-relative `.wkt` path, SHA-256 `revision`, `objectId`, `frameRef` and `source`. Use a writable Session with that exact workspace and an existing `runs` directory.

Use Fedora 43 x86-64, CPython 3.14, Bubblewrap and the fixed Fedora SFCGAL 2.0.0 build (CGAL 6.0.1, Boost 1.83.0). Place the signature-verified SFCGAL and GMP C++ RPM runtime files in `runtimeRoot` as regular files named `libSFCGAL.so.2.0.0` and `libgmpxx.so.4`. The bundle carries `backend-profile.json` with the verified geometry-library digests. Fedora supplies remaining shared libraries. SFCGAL is supplied separately under LGPL-2.0-or-later. The upstream library incorporates CGAL components under GPL terms. [Fedora SFCGAL package](https://packages.fedoraproject.org/pkgs/SFCGAL/SFCGAL/fedora-43.html) · [SFCGAL and CGAL licensing](https://www.osgeo.org/projects/sfcgal/)

Pass `schema_version: "1"`, `operation: "distance_3d"`, `model_a`, `model_b`, `tolerance_m` and `output_dir`. Each model identifies `dataset_ref`, `revision` and exactly one registered entry in `object_ids`. Each input has a 512-byte limit, coordinate magnitudes up to 1,000,000 m and up to nine fractional decimal digits. The tolerance is a numerical consistency budget from 1e-9 to 1e-3 m. One concurrent worker runs without network access and with a 384 MiB address-space limit and 2 CPU seconds. Publication is exclusive and caps the total output at 16 KiB. `result.json`, `qc.json` and `receipt.json` record distance, checks and the input/output identities.

The default `runtimeProfile` is `fedora43`. Explicit `cgal60` selects the amd64 builds pinned in `backend-cgal60.json` (SFCGAL 2.0.0, CGAL 6.0 and GMP C++ 6.3.0) with the same host libraries. Provision those two files separately. A mismatch stops registration. No automatic fallback occurs.

Unknown vertical references are refused. QC records signed `delta_z_m` (B minus A), absolute residual and the smaller of the requested tolerance and a four-epsilon relative check with a 1e-15 m floor. Coincident points require zero. No height transformation, profile extraction or mesh generation is performed.

The result record includes signed XYZ displacement, horizontal distance in metres and the approved local coordinate frame.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. The rendered message includes the Session and call IDs and the artifact references needed to verify the card. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### 3D point distance

#### What the model sees

`three_d.analyze` — The active Session receives one tool schema and a compact result with the distance in metres, QC and a relative artifact reference.

#### Token effect

The tool schema adds a fixed prompt cost. Input coordinates, backend metadata and hashes stay in the authorized artifact workflow.

#### KV Cache effect

Keep the tool set stable across turns to preserve the reusable tool-schema prefix.

## Known Limitations and Deferred Work

- Mesh and model-package distance, projected or mixed frames, closed volume, solid intersection and finite-segment visibility need separate verification. No GIS plugin is required to use the WKT point-distance operation.
