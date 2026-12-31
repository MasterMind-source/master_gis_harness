---
description: "Publish native QML, multi-layer SLD and reusable zonal JSON styles."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-styling

English | [中文](README.zh.md)

## Summary

Export native QGIS QML and multi-layer SLD for vector and raster data. SVG markers can use builtins or immutable asset packs. The bundled entry also writes JSON legends for fixed zonal layouts and multilingual thematic rasters.

## Table of Contents

- [Use this package](#use-this-package)
- [QML and SLD](#qml-and-sld)
- [Publication](#publication)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Enable `gis-map-styling` with canonical absolute `trustedRoots` and a writable workspace under one of them. Supply finite, strictly increasing `upperBounds`, one more `classes` entry than bounds, `noData` and an unused `output`. Each swatch needs a distinct trimmed `label` and a distinct `color` in `#RRGGBB` form. The file stores lowercase colors.

Omit `schemaVersion` or use 1 for two to four classes, nonwhite colors and printable ASCII labels up to 24 characters. Equality at a threshold stays in the lower class. Choose an ASCII .json filename at the workspace root.

Set `schemaVersion: 2` for two to eight classes and printable Unicode labels up to 64 characters, including Chinese, units, areas and percentages. White and neutral colors are allowed. Thresholds start the next class, so `upperBounds: [-0.25, -0.1, 0, 0.1, 0.25]` assigns 0.25 to the sixth class. Supply distinct `classCodes` from 1 through 65535 in legend order for a classified raster. Omit them to use 1 through the number of classes. Unicode .json paths may use existing workspace subdirectories.

## QML and SLD

Set `cartography` on the bundled entry with an absolute `qgisPrefix`, the installed `qgisVersion`, and `timeoutMs`, `memoryBytes` and `maxOutputBytes` limits. The sandbox uses system Python unless configured otherwise. Set `cartography.registryRoot` to the private store used by the asset registry to resolve installed SVG symbols.

Call `map.styling.export` with ordered layer IDs, renderer specs and a new `runs/name`. On Linux, the Host creates `runs/` if needed. Vector styles include single symbols, categories, graduated classes and literal field rules. Raster styles support pseudocolor, hillshade and RGB band selection.

Graduated styles take one swatch per class. With `method: manual`, supply `k + 1` strictly increasing numbers in `breaks`. You may omit `values`. Equal interval, quantile, Fisher–Jenks and standard deviation methods require field observations in `values`. Intervals include the lower limit and exclude the upper limit, except for the last class.

Set `noDataLabel` or `noDataColor` to style null attributes as a separate legend entry. The default label is `No data` and the default color is `#d9d9d9`. QML uses `IS NULL` and SLD uses `PropertyIsNull` for this entry. Numeric classes exclude nulls.

SVG point markers accept a builtin or a `pack-id:symbol` selector. The exporter binds files and hashes to one `assetSnapshotDigest`, matching an explicit or workflow pin when supplied. QML embeds the verified SVG bytes. SLD references the exported SVG files in the same directory. The v2 result includes each QML path and digest for layout consumers.

Use `map.styling.inspect` to check renderer structure and read the named layers or QML renderer type from a local style. QML and SLD parsing rejects DTDs, entity declarations, processing instructions, scripts and external links. The sandbox publishes the style directory after readback and preserves an existing destination. When inspection or export fails in the worker, the Host reports a fixed code, phase and reason.

## Publication

The tool links a complete private file into place and checks the published bytes. Existing files are preserved. After an interruption inspect the output before choosing a new name.

Cartography adapters can use `cartographyRequiresInspection(error)` to detect publication or cleanup failures that require operator inspection before another job.

## Dev Note

None.

## Model Experience

### Style creation

#### What the model sees

`map.create_style` returns the output path, SHA-256 hash, byte count and readback status. The legend stays in the file. The QML and SLD tools return verified layer counts, paths and hashes plus the asset snapshot digest when recorded.

#### Token effect

Input length grows with label count and text. The receipt omits the class list.

#### KV Cache effect

The tool uses normal Session history without changing cache settings.

## Known Limitations and Deferred Work

- The caller chooses thresholds and supplies annotations. This tool cannot validate source statistics or the rendering host’s font coverage. Fixed layout consumers require v1.
- SLD consumers vary in their support for raster color map modes and hillshade angle vendor options. QML preserves the PyQGIS renderer settings.
