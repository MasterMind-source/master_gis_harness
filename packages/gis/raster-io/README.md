---
description: "Read-only ENVI and GeoTIFF descriptors with bounded probes and stable input hashes."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-io

English | [中文](README.zh.md)

## Summary

Inspect ENVI and GeoTIFF metadata within a Session workspace and host-authorized roots. Results include per-band NoData, CRS, rotated affine bounds and input hashes. Each band receives a one-pixel readability probe. Full-image integrity and scientific suitability remain unverified. This optional bundle is disabled until an administrator configures its controlled system runtime and budgets.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The native bundle patch contributes one disabled `gis-raster-io` entry. [The profile example](examples/profile.json) declares the bundle selection; it does not activate the tool. Configure the entry with absolute `python`, canonical absolute `trustedRoots`, and positive finite integer `maxFileBytes`, `maxCells`, `memoryBytes`, `timeoutMs`, then enable it. No shipped profile automatically selects this bundle. PluginManager installation, profile restart and HMR are not validated by the package tests.

| Setting | Maximum | Meaning |
|---|---|---|
| maxFileBytes | 536870912 | Each raster's source bytes; header has a fixed 65536-byte limit |
| maxCells | 100000000 | Width × height × bands |
| memoryBytes | 4294967296 | Worker address-space cap; minimum 268435456; decode block cap is one eighth |
| timeoutMs | 180000 | Worker deadline, including startup |

The sole Tool is `raster.inspect` with `{ "input": "input/scene.tif" }`. Inputs use existing workspace-relative `.dat`, `.tif`, or `.tiff` paths. ENVI needs same-stem `.hdr`, 1–32 bands, supported standard scalar/complex types and exact declared bytes including header offset. BSQ, BIL and BIP are supported. Source and directory symlinks, absolute paths, URI/VSI paths, traversal, empty components, backslashes, pipes and NUL are refused. The authorized read area is the intersection of Session cwd and configured trusted roots.

Successful results contain the authoritative descriptor fields, explicit nullable metadata, file SHA-256 and timestamps. Zero is valid data unless the band explicitly declares NoData zero. Non-finite NoData is represented as `NaN`, `Infinity`, or `-Infinity` strings. Bounds use all four outer affine corners; resolution is the length of each pixel axis vector. Wavelengths and units from the ENVI header are declarations. External PAM/world/overview/mask sidecars are ignored. Missing CRS or transform remains null and is listed in `missing`.

Failures carry stable design error prefixes, including `PATH`, `SYMLINK`, `OUTSIDE_WORKSPACE`, `INVALID_HEADER`, `SIZE_MISMATCH`, `INPUT_SIZE`, `INVALID_RASTER`, `INVALID_GEOREFERENCE`, `CHANGED`, `CANCELLED`, `TIMEOUT` and `CONTRACT`. Cell budget refusals carry `INPUT_SIZE` with width, height, band-inclusive cell count and cell limit in `error.info.metrics`. A failure publishes no descriptor or GIS file. Native Tool call/result handling owns Session receipts. Cancellation and disposal await worker exit before private-directory cleanup; if exit cannot be established, the instance stops accepting work and retains private state for host inspection.

The `input` field may receive a relative raster path, the complete `gis_format_decode` result, or a reference with `artifact_kind: "geotiff"` and `path` plus `sha256` (or a single `files[0]`). Publish the decoded raster with a `.tif` or `.tiff` extension. The worker checks the supplied digest against its source snapshot and records verified references and any supplied `source_metadata` in `decodedSources`. Wrong artifact kinds and digest mismatches fail the operation.

Optional `memoryTierGiB` selects 1, 2 or 4 GiB for sandbox admission within `memoryBytes`. Optional `stagingBytes` sets the sandbox scratch quota independently of application budgets.

## Understand the implementation

<details>
<summary>Implementation internals</summary>

The native Cordis plugin registers one Tool through ToolsService and consumes the existing local subprocess provider. Linux directory descriptors and no-follow opens hold input identities during hashing and private snapshot creation. GDAL opens only the expected ENVI or GTiff driver read-only from the private directory. Source identities and hashes are checked again before returning. The backend resolves the shared `@deepseek-ai/dsh-raster-runtime` package at runtime, so this Plugin has no dependency on another GIS Plugin. [Runtime requirements and license limits](RUNTIME.md) describe the explicit system-runtime exception.

Package-owned Python tests measure an independently packed ENVI fixture matrix and a public GDAL TIFF oracle. The isolated build helper compiles the real peer closure, emits declarations, bundles with tsdown, packs with npm, verifies Python resource hashes and invokes the unpacked entry through actual native ToolsService and Session services. All test outputs and dependency installs belong in task-owned directories.

</details>

## Interaction details

The Tool returns bounded metadata and warns that only one pixel per band was probed. It never converts, warps, computes statistics or validates radiometry, dates, registration, clouds or forest truth. `science.radiometry` remains `UNKNOWN`; all other science states remain `UNVERIFIED`.

## Dev Note

None.

## Workflow execution

Raster inspection uses a single-thread worker budget. Its workflow declaration treats the descriptor as a read-only report and requires explicit coordinates and units for the input raster.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `raster.inspect`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Linux is the supported execution target; Windows is UNTESTED. Full-raster decoding, every ENVI variant, every GeoTIFF codec, concurrent hostile same-UID modification and network-filesystem atomicity are not certified. One inspector instance accepts one active call. System GDAL/libseccomp and dependency licensing/CVE review are deployment responsibilities. No scientific or business certification is inferred from readable metadata.
