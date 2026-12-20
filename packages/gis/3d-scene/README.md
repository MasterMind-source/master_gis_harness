---
description: "Compose portable local scenes from approved embedded glTF models."
kind: package-bundle
---

# Portable local scenes

English | [中文](README.zh.md)

## Summary

Compose portable local scenes from approved embedded glTF models.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-3d-scene@0.1.0` registers `three_d.scene.compose`. It packages approved self-contained GLBs as ordered layers with local metre translations, visibility, and an initial camera. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested deployment uses Fedora x86-64 with CPython 3.14, Bubblewrap and GNU coreutils. The packaged standard-library worker runs offline.

Set a canonical absolute `workspaceRoot` and `inputs` approvals for `assets/<name>/scene.json`. Each approval gives the scene plan `path`, lowercase `sha256`, `frameId`, `source`, `sourceVersion` and `terms`. Add a `resources` list containing each relative GLB `uri`, lowercase `sha256`, `frameId`, `source`, `sourceVersion`, `terms`, `attribution` and `allowPackageCopy`. Composition requires explicit copy approval for every resource and a writable Session with a real `runs/` directory.

Calculate `scene_revision` as SHA-256 over compact UTF-8 JSON `[planSha256, ...sortedResourcePairs]` followed by one LF. Each pair is `[uri, sha256]`, sorted in ASCII URI order.

```json
{"schema_version":"1","scene_ref":"assets/site/scene.json","scene_revision":"<64 lowercase hex digits>","output_dir":"runs/site-scene"}
```

Use `schema_id` of `gis-harness/local-scene-plan@1.0` and a `frame` with `id` matching the approvals, `kind` of `LOCAL_UNREFERENCED`, `unit` of `m`, `upAxis` of `Z` and null horizontal and vertical datums. The `camera` supplies `positionM`, `targetM`, `upHint` and `verticalFovDeg`. Each ordered layer supplies a unique `id`, approved `resource`, `translationM` and Boolean `visible`. For placement, a consumer applies glTF Y-up to scene Z-up, then the supplied translation in local metres.

The closed profile accepts up to 128 layers and 64 GLB references in a 32 MiB input snapshot. The tool writes the versioned `scene.json`, a bounded `summary.json`, `receipt.json` and approved GLBs under `resources/`. Equal bytes use one SHA-256 filename, with all source attributions recorded in the scene manifest. The portable folder retains relative references after moving. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies a receipt if publication completed before cancellation settled. `OUTCOME_UNKNOWN` blocks the instance pending review.

Resource checks decode finite position records and validate index references before packaging. The host checks the camera basis against the look-at direction. Full glTF conformance and renderer compatibility remain unevaluated.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### Local scene composition

#### What the model sees

`three_d.scene.compose` returns the approved scene revision, local reference frame, layer and resource counts, validation scope, and scene and receipt references.

#### Token effect

Per-layer placement and resource attribution stay in the scene manifest. The tool response remains bounded as layers increase.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

## Known Limitations and Deferred Work

- This release accepts static geometry-only GLBs with one scene, an embedded binary buffer and a tree of nodes. Textures, extensions, terrain, tilesets, animations, mixed or geodetic frames, complete GLB conformance, viewer compatibility and surveying accuracy are outside this profile.
