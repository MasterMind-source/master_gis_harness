---
description: "Render local GeoTIFFs as fixed maps or multilingual thematic PNGs with an optional QA mask."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-production

English | [中文](README.zh.md)

## Summary

Enable the bundled entry to export a single-band GeoTIFF and a local JSON style as a PNG. Choose the fixed layout for v1 styles or a metric paper size for v2. The tool verifies the image and records SHA-256 hashes of each input and the published file.

## Table of Contents

- [Use this package](#use-this-package)
- [Publication and recovery](#publication-and-recovery)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

For a printable offline atlas, pass only `composite` with two single-layer WGS84 GeoPackages or GeoJSON files in `inputs`, a new `.html` in `output` and `columns`, `rows` and two `titles` in `options`. Up to 64 sheets show matching extents, linked zoom, reset and clickable attributes. The file embeds SVG and JavaScript. The card reports sheets, periods and features.

Enable `gis-map-production` in a Linux profile with a local subprocess provider and writable Session under `trustedRoots`. Configure absolute `python` and `qgisPrefix` paths, exact `qgisVersion`, `maxFileBytes`, `maxOutputBytes`, `memoryBytes`, `timeoutMs` and the reserved `maxZones`. The worker requires PyQGIS, GDAL, libseccomp and a filesystem supporting `O_TMPFILE`. For v2 add NumPy, Pillow, fontTools and a font under `/usr/share/fonts` covering every label.

Pass `raster`, `style`, `title` and an unused `output` path in the workspace. Use a self-contained .tif in a local projected EPSG metre CRS other than 3857. The style file stands alone. No other GIS plugin must be loaded.

### Fixed layout

Omit `layoutVersion` for a 1260 × 840 map of up to four million source pixels. Use an ASCII title and root-level ASCII .png filename. Optional `overlay` and `overlayLayer` identify a same-CRS GeoPackage layer. Polygon outlines preserve raster colors.

A `schemaVersion: 1` style pairs `upperBounds` with `classes`, or supplies `breaks`, `labels` and `colors`. Both forms require `noData`. Each finite upper bound belongs to the lower class.

### Thematic layout

Set `layoutVersion: 2` and supply integer `widthMm` (180–420), `heightMm` (140–420) and `dpi` (96–300). The page can span up to 4800 pixels per side and 16 million pixels overall. A 297 × 210 mm page at 300 dpi yields 3508 × 2480 pixels. Unicode titles, optional `subtitle`, legend `unit` and .png paths in existing subdirectories are supported. The page shows a WGS84 graticule, grid north, a metric scale and the EPSG code.

Provide a `schemaVersion: 2` style with 1–7 increasing `upperBounds`, one more ordered `classes` entry than thresholds, a distinct positive UInt16 value per class in `classCodes`, and `noData`. Each swatch carries a `label` and a distinct `#RRGGBB` color. Prefer verified integer codes (`rasterMode: codes`, the default). For continuous `values`, each interval includes its lower threshold and excludes its upper threshold. The last class includes all values at or above the final threshold.

Use a north-up, unrotated raster with at most eight million pixels. NoData is transparent with a white legend swatch. An aligned `qaRaster` paints 1 as gray (`#888888`, reserved with the label `质量异常`) even over NoData. Zero and masked cells leave the base unchanged. Class counts describe the source before the overlay.

## Publication and recovery

The worker snapshots inputs, checks the decoded PNG dimensions and rechecks source identities. Both PNG and serialized receipt must separately fit `maxOutputBytes` (up to 16 MiB) before exclusive publication. `OUTPUT_SIZE`, `MISSING_GLYPH` and `LAYOUT` leave the destination untouched. Reduce dpi, install a covering font such as Noto Sans CJK SC, or shorten labels. After cancellation or a worker failure inspect the destination before retrying with a new name.

## Dev Note

None.

## Model Experience

### Map export

#### What the model sees

`map.produce` returns file identities, QC and layout metadata. The v2 `map.thematic` record includes the font family, path, face index, glyph coverage count, class counts, QA count and panel rectangles in pixels.

#### Token effect

Receipt size grows with labels and paths. Raster cells and PNG bytes stay in files.

#### KV Cache effect

Tool calls and receipts enter normal Session history. The plugin changes no cache setting.

## Known Limitations and Deferred Work

- The fixed layout alone supports vector overlays. The thematic layout rejects extreme aspect ratios and text that cannot fit at five points. Area and percentage labels are supplied by the caller. The map provides no legal or scientific certification.
