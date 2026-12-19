---
description: "Evaluate the NOAA GEOID18 CONUS grid 4 for NAD83(2011), epoch 2010.0 and NAVD88 heights."
kind: package-bundle
---

# NOAA GEOID18 reference heights

English | [中文](README.zh.md)

## Summary

Evaluate the NOAA GEOID18 CONUS grid 4 for NAD83(2011), epoch 2010.0 and NAVD88 heights.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-geodesy-reference@0.1.0` registers `geodesy.reference.geoid18_height`. It evaluates the corrected GEOID18 CONUS grid 4 and reports the modeled NAVD88 height from an NAD83(2011) ellipsoid height at coordinate epoch 2010.0. GIS plugin package, tool and service dependencies are zero.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The reference profile supplies the frame, epoch, vertical datum, ellipsoid, grid hash and layout, and the separation scale and offset. Custom grids use the same little-endian header and interior spline. The caller supplies coordinates in the declared frame, and the operator approves the grid bytes separately.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 with native Session, sandbox policy, tools and local subprocess services. Enable it with an absolute canonical `workspaceRoot` and `inputs` entries containing a relative `path` and the approved `sha256`. Put the [corrected NOAA grid](https://www.ngs.noaa.gov/PC_PROD/GEOID18/Format_pc/g2018u4.bin) under `assets/`, create `runs/` and enable workspace writes. The accepted digest is `17f11f6b1f3d0078fbf89ed2bf462ceed2916fcab3d8f4e464a7c6a57afff018`.

```json
{"input":"assets/g2018u4.bin","latitude":41.5666666667,"longitude":-72.65,"ellipsoidHeightM":0,"frame":"NAD83(2011)","coordinateEpoch":2010.0,"verticalDatum":"NAVD88","output":"runs/height"}
```

Coordinates are signed decimal degrees and heights are in metres. For points within a complete grid interior window, the tool applies a separable 6×6 natural spline and returns `H = h − N`, with orthometric height `H`, input ellipsoid height `h` and modeled geoid height `N`. It checks the frame, epoch and datum declarations and rejects outside and near-edge points. Establish that the surveyed location and coordinate source are appropriate for NAVD88 before using the model. [NOAA GEOID18 technical details](https://geodesy.noaa.gov/GEOID/GEOID18/geoid18_tech_details.shtml)

The result directory contains `summary.json` and a versioned `receipt.json` with the model release, source history, input and output hashes. The offline Linux x86-64 variant uses Node 24, CPython 3.14.5, Bubblewrap and GNU coreutils. The grid budget is 5.5 MB with a 30-second deadline. The tool protects existing outputs and waits for worker exit on cancellation.

## Dev Note

None.

## Model Experience

### Geoid18 height evaluation

#### What the model sees

`geodesy.reference.geoid18_height` returns the frame, epoch, datum, geoid height, modeled orthometric height and receipt references.

#### Token effect

The tool adds one declaration and one numeric summary per invocation. Grid cells stay in the local artifact.

#### KV Cache effect

Each invocation appends a result to the Session history. Enabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- This release covers the corrected CONUS grid 4 interior. Uncertainty grids, datum coverage certification, tide or epoch conversion and external surveyed height accuracy require separate evaluation.
