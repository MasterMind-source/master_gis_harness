---
description: "Audit published COLMAP camera poses and registration coverage with their image manifest."
kind: package-bundle
---

# COLMAP pose quality

English | [中文](README.zh.md)

## Summary

Audit published COLMAP camera poses and registration coverage with their image manifest.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-photo-quality@0.1.0` registers `photo.quality.pose_audit`. It checks registration coverage and internal pose consistency for the published Drone Building Scans PINHOLE exports. GIS plugin package, tool and service dependencies are zero.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The quality profile sets the quaternion tolerance, translation limit, principal-point offset and minimum registration fraction for the approved COLMAP PINHOLE scenes.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Enable it with an absolute canonical `workspaceRoot` and `inputs` entries containing the relative scene directory `path` and `sha256s` for `cameras.txt`, `images.txt` and `images.csv`. Store the original export and acquisition manifest under `assets/flat-roof` or `assets/shingle-roof`. Use the files from the pinned revision `19b3ce9cccf3e8fd414ff705f75d0f2105846fc1` and their approved digests. Create `runs/` and enable workspace writes. [Publisher and CC BY 4.0 data](https://github.com/Matt1Up/drone-building-scans-dataset/tree/19b3ce9cccf3e8fd414ff705f75d0f2105846fc1)

```json
{"input":"assets/shingle-roof","output":"runs/shingle-qc"}
```

The audit matches the registered image names to the manifest, verifies camera references and PINHOLE dimensions, and computes camera centers from the COLMAP world-to-camera poses. It publishes `summary.json`, `camera-centers.json` and a versioned `receipt.json`. The native model frame and publisher scale designation remain explicit. The receipt carries original source URLs, version and three input hashes. Credit Matthew Guertin when reusing the published data. [COLMAP coordinate convention](https://colmap.github.io/format.html)

The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library text and CSV readers, Bubblewrap and GNU coreutils. Worker input is limited to 250,000 bytes per file and 1,200 records, with a 30-second deadline. Existing output directories are protected. Cancellation waits for the worker to exit.

## Dev Note

None.

## Model Experience

### Pose audit

#### What the model sees

`photo.quality.pose_audit` returns registration coverage, pose checks, measurement scope and references to camera centers and the receipt.

#### Token effect

The tool adds one declaration and a compact result. Individual centers and missing frame names stay in the outcome file.

#### KV Cache effect

Invocations append tool results to the current Session. Enabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- The publisher exports contain camera poses and blank observation lines. Reprojection residuals, original image-byte integrity, independent check points, external accuracy and statutory grades require additional evidence and evaluation.
