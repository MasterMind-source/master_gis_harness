---
description: "Place and verify PyQGIS map labels and export reusable labeling QML."
kind: package-bundle
---

# GIS Map Labeling

English | [中文](README.zh.md)

## Summary

Place labels across point, line and polygon layers in one PyQGIS render. Export a checked PNG preview and a native labeling QML for each layer.

## Table of Contents

- [Usage](#usage)
- [Label placement](#label-placement)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the bundled entry in a trusted writable workspace. Configure `python`, `qgisPrefix`, `qgisVersion`, `trustedRoots`, `maxFileBytes`, `maxOutputBytes`, `memoryBytes` and `timeoutMs`. The runtime needs QGIS 3.44 or later with GDAL and fonts installed in the sandbox. Each invocation uses private Qt and QGIS directories.

Call `map.labeling.render` with local vector layer bindings, an EPSG preview extent, pixel dimensions and DPI, and a new `runs/name`. On Linux, the Host creates `runs/` if needed. Bind renderer QML in `style` and labeling QML in `labelingQml`. The tool publishes the preview and verified QML files together. When the worker refuses a preview, the Host reports a fixed code, phase and reason.

## Label placement

Choose one field style or up to 16 rules per layer. Rules compare attributes and literal values and may end with `ELSE`. A layer with only an obstacle weight contributes features for avoidance. A higher priority favors a label when space is limited. Clearance, offset and line repeat distances use millimetres. The preview reports placed and suppressed labels.

Use curved placement to follow lines. Optional buffers add a configurable halo. Straight labels can wrap at a specified character, use a filled background or draw a line callout. Qt tries the requested installed fonts, followed by CJK and sans-serif families. Preview verification rejects overlapping label footprints and CJK text that the selected font cannot render.

## Dev Note

The package exports `LabelingLayer`, `LabelStyle`, `LabelPreview` and their schemas for cartography callers. Consumers can reuse `qmlFiles[].path` as `labelingQml` in [map atlas](../map-atlas/README.md). The importer checks static UTF-8 XML and rebuilds native settings from the versioned data profile.

The production pipeline uses the same native label footprints to measure the fraction of placed labels that intersect another label. Parts of one curved label count as a single label.

## Model Experience

### Session context

#### What the model sees

The GIS v2 receipt from `map.labeling.render` includes preview dimensions, counts of placed and suppressed labels, overlap verification, and paths and hashes for the exported QML files.

#### Token effect

Each QML file adds one metadata entry to the response.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Import accepts the versioned labeling profile written by this tool. Placement and available glyphs depend on the data, viewport and fonts installed in the worker.
