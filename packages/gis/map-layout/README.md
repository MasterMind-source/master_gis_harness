---
description: "Render multi-frame PyQGIS maps to PNG and portable QPT."
kind: package-bundle
---

# GIS Map Layout

English | [中文](README.zh.md)

## Summary

Compose offscreen PyQGIS maps with a primary frame, inset extents and a legend drawn from the styled layers. Export a checked PNG and portable QPT. The fixed zonal statistics layout is also available.

## Table of Contents

- [Usage](#usage)
- [Multi-frame layouts](#multi-frame-layouts)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`map.export_layout` writes a 1260 × 840 PNG with the zonal mean, class legend, metric scale bar, band and EPSG label. Provide a workspace-relative GeoPackage and its `raster.zonal_statistics` JSON, the same layer and zone ID field, an included band and a new PNG filename. The tool verifies the dataset hash and exact zone IDs before rendering.

When omitted, the fixed baseline uses value classes ≤ 1.5, (1.5, 2.5], > 2.5 and NoData. A style JSON must be a plain object with schemaVersion 1, 1–3 increasing upperBounds, 2–4 classes, and a noData class; labels and colors are validated before rendering. The GeoPackage must use a projected EPSG coordinate system with metre units and contain valid 2D polygons or multipolygons. Only local, self-contained inputs are supported.

Enable the bundled patch with an absolute system Python, QGIS prefix, measured PyQGIS version, trusted workspace roots and resource limits. The backend needs Linux, GDAL, libseccomp and a workspace filesystem supporting `O_TMPFILE`. A completed receipt provides input and output SHA-256 hashes for preview, project association and delivery.

## Multi-frame layouts

Set `cartography: true` on the same bundled entry to enable `map.layout.render`. Bind distinct logical IDs to local GeoJSON, non-WAL GeoPackage feature tables or GeoTIFF files. Optionally bind renderer-only QML from [map styling](../map-styling/README.md). Provide a new `runs/name`. On Linux, the Host creates `runs/` if needed.

Supply a page size and DPI, a title and an ordered frame list starting with the primary map. Title and metadata fields each take one printable line and a 5–48 point font. Give each box room for the whole line. Coordinates on the page are millimetres. Each frame selects layers and a finite extent in its own EPSG CRS. Insets show the linked primary extent. Optional items include a styled-layer legend, grid and coordinate annotations, metadata, neatline, grid-north arrow and metric scale bar. The scale bar requires a projected metre CRS for the primary frame. Reserve room for dynamic legend and scale content. Diagnostics distinguish an unreadable layer, an invalid CRS and a geometry mismatch between a style and its layer.

The sandbox runs Qt offscreen with private XDG and QGIS profile directories. It reads back the PNG and QPT before publishing both files. Reuse a portable QPT by passing `template` and replacement local layer bindings in place of `spec`. The importer checks the native items and portable layout specification before rebuilding the composition. It rejects DTDs, external entities, processing instructions and active XML content.

## Dev Note

The print worker reports frozen binding mismatches as `OUTPUT_QC_FAILED` and export budget exhaustion as `RESOURCE_LIMIT` in the export phase. See [candidate publication and recovery](../map-production/README.md#publication-and-recovery).

## Model Experience

### Session context

#### What the model sees

`map.layout.render` returns the PNG and QPT hashes, decoded image dimensions and verified map frame counts in a GIS v2 receipt.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- QPT import accepts the portable profile emitted by this engine. Dataset paths are omitted from QPT and supplied separately when importing.
