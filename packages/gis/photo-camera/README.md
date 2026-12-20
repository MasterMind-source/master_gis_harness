---
description: "ExifTool JPEG camera metadata inspection."
kind: package-bundle
---

# Photo camera metadata

English | [中文](README.zh.md)

## Summary

ExifTool JPEG camera metadata inspection.

## Table of Contents

- [Usage](#usage)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

This optional package owns `photo.camera.inspect`. It reads approved Session JPEGs through ExifTool and reports image dimensions, observed camera and capture metadata, byte count and SHA-256. A missing calibration or datum stays unknown.

Enable the bundled Cordis patch with canonical deployment paths for Python, Bubblewrap, ExifTool and a Session workspace. Pin the ExifTool version and binary SHA-256. The worker uses a private scratch directory, a read-only mount view and an isolated network namespace. The initial limit is 25 images and 16 MiB total. Processing uses one managed call at a time.

## Interaction details

The tool takes Session-relative JPEG paths and distinct image IDs. A successful result returns bounded structured metadata and a source receipt. Unsafe paths and unavailable or mismatched runtimes return native errors. Omit `detail` or set it to `full` for the full metadata result. Select `intake` for a smaller model-visible result with camera, dimensions, signed EXIF latitude and longitude in decimal degrees, datum, source path, byte count and SHA-256. Missing observations remain `null`. Treat the coordinates as observations and use the source digest to verify the selected image revision. Both modes include the ExifTool identity and call receipt.

Both modes require ExifTool dimensions to match the JPEG frame. Signed coordinates require a valid hemisphere reference. Focal length in millimetres remains an EXIF observation. The `evidence` object binds the verified image count to the checked metadata and source digests.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `photo.camera.inspect`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The first release covers JPEG EXIF observations. MakerNotes, calibration and control-data imports, other formats, deployment compatibility outside the tested Linux environment, and scientific validation remain open. This package does not adjust imagery.
