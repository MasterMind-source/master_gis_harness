---
description: "Export coverage-driven PyQGIS atlases with checked page manifests."
kind: package-bundle
---

# GIS Map Atlas

English | [中文](README.zh.md)

## Summary

Export one map page per selected vector feature. Each page includes a fixed index map that outlines the active primary map extent.

## Table of Contents

- [Usage](#usage)
- [Atlas exports](#atlas-exports)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the bundled entry in a trusted writable workspace. Configure `python`, `qgisPrefix`, `qgisVersion`, `trustedRoots`, `maxFileBytes`, `maxOutputBytes`, `memoryBytes` and `timeoutMs`. The worker uses the PyQGIS and GDAL runtime in the GIS sandbox with private Qt and QGIS directories.

Call `map.atlas.export` with a new `runs/name`. On Linux, the Host creates `runs/` if needed. Bind local GeoJSON, GeoPackage feature tables or GeoTIFF layers. Supply a vector coverage layer, a page size and frame rectangles in millimetres, a shared EPSG CRS, and an index extent that contains each primary extent. Use margin scaling for line and polygon coverage or a fixed denominator for any geometry. The optional name frame draws each page name.

Filter using attribute comparisons with literal values. Supply the exact sort field or use feature ID order. A page name expression can concatenate attributes and literals. The file names use one-based page numbers, so repeated or multilingual names stay in the manifest.

## Atlas exports

Choose PNG, TIFF, GeoTIFF, PDF, SVG or GeoPDF at 72–600 DPI. GeoTIFF embeds the primary map’s transform and CRS in the full-page image. PDF and SVG preserve vector geometry and text where supported by the renderer. GeoPDF uses ISO georeferencing and must open with GDAL in the requested CRS. An unavailable GeoPDF driver returns a capability error.

Use closed GeoPackages with no active transaction sidecars. The atlas verifies the same input bytes during planning and export, then checks all outputs before publishing the directory. `atlas.json` records each page index and feature ID, and each file’s relative name, format, size and SHA-256. The manifest lists files in request order.

## Dev Note

Use `AtlasSpec`, `AtlasLayer`, `AtlasManifest` and the exported schemas to prepare inputs and consume results. `atlasSpecSchema` validates an atlas specification as a standalone value. The tool declares `spec` as a required parameter. Atlas layer bindings accept QML from [map styling](../map-styling/README.md) and [map labeling](../map-labeling/README.md).

## Model Experience

### Session context

#### What the model sees

The GIS v2 receipt from `map.atlas.export` includes the manifest hash, page count, file count, DPI, index map and verified GeoPDF count.

#### Token effect

The response grows with the number of pages and file formats.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Each run supports up to 24 pages and 25 million pixels per page. Embedded rasters retain raster content in vector exports. SVG text uses the viewer’s installed fonts.
