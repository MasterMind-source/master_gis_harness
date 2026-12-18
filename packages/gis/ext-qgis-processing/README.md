---
description: "Fixed QGIS Processing centroids provider."
kind: package-bundle
---

# QGIS Processing provider

English | [中文](README.zh.md)

## Summary

Fixed QGIS Processing centroids provider.

## Table of Contents

- [Usage](#usage)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

This optional package owns `gis_ext_qgis_processing.run`. It runs only `native:centroids` with one centroid per valid projected Polygon or MultiPolygon feature. The result is a new GeoPackage. Centroids can fall outside source polygons and output FIDs can change.

Enable the bundled Cordis patch with canonical deployment paths for Python with GDAL, Bubblewrap, `qgis_process` and a Session workspace. Pin the QGIS version and binary SHA-256. The worker uses a private network namespace and passes a fixed argument vector to QGIS with third-party plugins and Python disabled. Inputs are snapshotted and outputs are independently reopened before exclusive publication.

## Interaction details

The tool accepts one Session-relative GeoPackage and explicit layer, the pinned algorithm, `allParts: false`, and a new output name. It returns a bounded structured receipt containing source and result identities. Refusals return through the native tool error path.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_qgis_processing.run`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The first release covers bounded, valid, two-dimensional polygon layers in projected metre coordinates. Other algorithms, other geometry dimensions and formats, whole-platform installation, and scientific data suitability remain open.

When the host maps the tool to a GIS route, execution requires the current native route and an exclusive lease on the mapped target.
