---
description: "Authenticated, bounded read-only GIS thumbnails in the native Sidebar."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-data-preview

English | [中文](README.zh.md)

## Summary

Attach a selected feature, a raster view with optional comparison, or a local 3D surface pick to the current conversation. The Host checks file hashes and workspace revisions again on send. The sandbox reports the displayed coordinates in metres to three decimal places. Remove expired selections and attach them again.

The `gis-data-preview` plugin displays PNG, JPEG, GeoPackage, GeoJSON, FlatGeobuf and GeoTIFF through the native Gateway and Session file Sidebar. It adds no model Tool or execution engine.

Small GeoPackages with a declared CRS also support read-only pan, zoom, layer visibility, feature attributes and comparison with one workspace GeoPackage in the same CRS.

## Table of Contents

- [Configuration](#configuration)
- [Implementation](#implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Configuration

Add `@deepseek-ai/dsh-gis-data-preview` to a Web profile’s bundle list. Its patch mounts the existing Typert provider and the native right-sidebar client. Both shipped GIS profiles include this bundle. Set `GIS_BACKEND_PYTHON` to an absolute Python executable with Pillow, NumPy and GDAL/OGR available in isolated mode (`-I`). Set `GIS_WORKSPACE_ROOT` to an absolute, canonical root for permitted Session workspaces. The defaults are `/usr/bin/python3` and the launch directory.

## Implementation

`gisDataPreview.preview` accepts an authenticated `workspaceFileScope` lookup rather than a client-supplied root. Both deployment and Session roots constrain reads. Every path component must be free of symlinks; the opened descriptor is verified through Linux `/proc/self/fd`. A bounded in-memory read produces a separate mode-0600 snapshot in a private temporary directory. The snapshot is removed after success, refusal, cancellation or renderer failure. GeoPackage transaction sidecars cause refusal.

Static thumbnail input is limited to 16 MiB, images to 16 million pixels, GeoTIFF to the GTiff driver and 1–32 bands, GeoPackages to 8 layers, 2000 features and 40000 vertices. Multi-layer data requires matching known CRSs. Rendering has a 10-second deadline, a 1-MiB stdout cap, an 8-KiB stderr cap and a 512-KiB output PNG cap; thumbnails fit 960 × 640. One active request per service is allowed. Tab navigation cancels obsolete requests and suppresses stale results.

The dataset view streams a private snapshot of up to 32 MiB for GeoJSON and 256 MiB for GeoPackage, FlatGeobuf and GeoTIFF. It lists up to 64 layers and shows the selected layer’s CRS and available total feature count. The map displays the last completed sample and its extent while a newer request loads. Attributes follow source order across the whole layer, in pages of 25 records with up to 24 fields and a last page offset of 20,000. GeoTIFF band selection shows a nearest-neighbor grayscale sample and its valid range. Changing a layer, extent, page or band cancels the superseded request.

Static thumbnails show the actual byte hash and Session identity. A call identity and recorded QC are displayed only when persisted successful Tool call/result pairs match the Session, call, tool, absolute path and current hash. Missing, oversized, failed or mismatched records remain unverified. QC is displayed as recorded data, never recomputed or endorsed by preview.

## Model Experience

### Read-only preview

#### What the model sees

None. Preview registers no `Tool`, prompt or Session event and sends no thumbnails to the model.

#### Token effect

None. Preview does not modify model requests.

#### KV Cache effect

None. Preview does not modify model request prefixes.

## Known Limitations and Deferred Work

- Thumbnails are exploratory displays, not scientific validation. Geometry is drawn in its existing coordinate system without reprojection or alignment claims. Raster display uses nearest-neighbor first-band real numeric samples, excluding nonfinite, NoData and GDAL-masked values. The sampled finite valid range maps to grayscale; invalid pixels are transparent and constant valid values use mid-gray. DTO and UI report band count, CRS, resolution, NoData, mask type, sampled range and EXPLORATORY_ONLY status. This range is not full-dataset statistics; the thumbnail is not RGB true color or certified classification. Unsupported or oversized data is refused. Source matching recognizes the archived vector buffer/reproject/clip and spatial intersection-count result formats; other formats remain unverified.

- The descriptor check requires Linux `/proc`; Windows is unverified. Decoder isolation, private snapshots and deadlines limit exposure but do not constitute an operating-system sandbox for hostile native decoder vulnerabilities. Large Session logs above 4 MiB or 10000 events do not supply source identity. The interactive map uses source geometry and supports viewport sampling. Basemaps, export, editing and analysis are outside the plugin’s scope.

<a id="dev-note"></a>
### Dev Note

Generate descriptors with `node_modules/.bin/tsx scripts/generate-typert.ts`, compile both package face projects using `tsc -b`, and run the package `tsdown` configuration. Focused Python tests invoke real Pillow/GDAL fixtures and TypeScript checks; use the deployment Python executable with `-m pytest packages/gis/data-preview/tests/test_preview.py`. Native-provider checks exercise process completion, cancellation, deadline and output loss. Browser verification uses the shipped `apps/web/tests/scaffold.ts` against built Host and Web artifacts.

An ingestion receipt can verify a preview when the saved call and result match its Session, path, call ID, and file SHA-256. This status verifies artifact identity.
