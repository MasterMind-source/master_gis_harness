---
description: "Validate local 3D Tiles references and Cartesian bounds."
kind: package-bundle
---

# Local 3D Tiles closure and bounds

English | [中文](README.zh.md)

## Summary

Validate local 3D Tiles references and Cartesian bounds.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`gis-3d-tiles@0.1.0` registers `three_d.tiles.validate`. The `explicit_local_glb_bounds_v1` profile checks that a 3D Tiles 1.1 tree references its exact approved GLB closure, and that decoded triangle positions and child boxes fit the declared tile bounds. It has zero GIS plugin package, tool and service dependencies.

## Deploy and invoke

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested platform is Fedora 43 x86-64 with CPython 3.14, Bubblewrap and GNU coreutils. The bundled standard-library worker runs offline.

Enable the bundle with a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval gives `path` as `assets/<name>/tileset.json`, lowercase `sha256` of that file, `contents` as an array of relative `uri` and lowercase `sha256` pairs, plus `source`, `sourceVersion`, `terms` and `frameId`. Provision the supplied Cartesian frame in metres. The tool records it as `LOCAL_UNREFERENCED`. Use a writable Session and an existing `runs/` directory.

Calculate `tileset_revision` as SHA-256 over the UTF-8 compact JSON array `[tilesetSha256, ...sortedContentPairs]` followed by one LF, where each pair is `[uri, sha256]` and sorting uses ASCII URI order. The tool checks the revision and each file's identity and bytes.

```json
{"schema_version":"1","tileset_ref":"assets/site/tileset.json","tileset_revision":"<64 lowercase hex digits>","profile":"explicit_local_glb_bounds_v1","output_dir":"runs/site-check"}
```

The profile accepts an explicit REPLACE tree with empty parents and one distinct embedded GLB at each leaf. Boxes are axis-aligned with positive half lengths. Tile transforms are translations. The worker applies the static glTF node chain, then the glTF Y-up to tile Z-up rotation, before comparing decoded positions with tile bounds. The box tolerance is 1 µm. The report includes world coordinates within the declared local frame and counts over position records and triangles. The profile allows 128 tiles, depth 8 from the root, up to 64 GLBs, and 32 MiB for the approved input snapshot.

Read `report.json`, `summary.json` and `receipt.json` in the new result directory. Cancellation waits for worker exit. `OUTPUT_COMMITTED` points to the receipt if publication won the race. `OUTCOME_UNKNOWN` blocks the instance pending review.

Both tileset and per-GLB JSON are limited to 256 KiB. Each GLB is limited to 8 MiB. The aggregate caps are 200,000 positions and 200,000 triangles. POSITION min and max must match decoded float32 extrema before transforms. Geometric errors cannot increase down the tree and must be zero at leaves. Validation covers only the approved file set. Unlisted workspace files are never enumerated.

The report includes aggregate content bounds after accumulated translations. Decoded positions outside ±10,000,000 m in the declared local frame fail validation.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### Local tileset validation

#### What the model sees

`three_d.tiles.validate` returns tile and triangle counts, the approved revision, placement and validation scope, and references to the report and receipt.

#### Token effect

The tool returns bounded counters. Per-content bounds are stored in the report.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

## Known Limitations and Deferred Work

- This release covers the local resource closure and Cartesian bounds of the declared profile. Full Cesium Validator format conformance, source-model equivalence, measured accuracy, oriented boxes, geodetic frames, archive containers, external and implicit tilesets, texture and metadata extensions, generation, LOD and network publishing remain outside the profile.
