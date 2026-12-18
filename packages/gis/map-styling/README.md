---
description: "Create reusable JSON styles for fixed zonal maps and multilingual thematic rasters."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-styling

English | [中文](README.zh.md)

## Summary

Enable the bundled entry to write a reusable JSON legend in a Linux Session workspace. The style records explicit thresholds, ordered classes and a separate NoData entry. Choose v1 for fixed zonal layouts or v2 for multilingual maps and integer class codes.

## Table of Contents

- [Use this package](#use-this-package)
- [Publication](#publication)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Enable `gis-map-styling` with canonical absolute `trustedRoots` and a writable workspace under one of them. Supply finite, strictly increasing `upperBounds`, one more `classes` entry than bounds, `noData` and an unused `output`. Each swatch needs a distinct trimmed `label` and a distinct `color` in `#RRGGBB` form. The file stores lowercase colors.

Omit `schemaVersion` or use 1 for two to four classes, nonwhite colors and printable ASCII labels up to 24 characters. Equality at a threshold stays in the lower class. Choose an ASCII .json filename at the workspace root.

Set `schemaVersion: 2` for two to eight classes and printable Unicode labels up to 64 characters, including Chinese, units, areas and percentages. White and neutral colors are allowed. Thresholds start the next class, so `upperBounds: [-0.25, -0.1, 0, 0.1, 0.25]` assigns 0.25 to the sixth class. Supply distinct `classCodes` from 1 through 65535 in legend order for a classified raster. Omit them to use 1 through the number of classes. Unicode .json paths may use existing workspace subdirectories.

## Publication

The tool links a complete private file into place and checks the published bytes. Existing files are preserved. After an interruption inspect the output before choosing a new name.

## Dev Note

None.

## Model Experience

### Style creation

#### What the model sees

`map.create_style` returns the output path, SHA-256 hash, byte count and readback status. The legend stays in the file.

#### Token effect

Input length grows with label count and text. The receipt omits the class list.

#### KV Cache effect

The tool uses normal Session history without changing cache settings.

## Known Limitations and Deferred Work

- The caller chooses thresholds and supplies annotations. This tool cannot validate source statistics or the rendering host’s font coverage. Fixed layout consumers require v1.
