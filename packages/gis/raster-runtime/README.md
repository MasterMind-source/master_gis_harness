---
description: "Isolated Python and GDAL resources for raster processing."
kind: package-reference
---

# Shared raster runtime

English | [中文](README.zh.md)

## Summary

Isolated Python and GDAL resources for raster processing.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

This internal package contains bounded Python/GDAL descriptor, snapshot, grid-comparison and no-replace publication primitives shared by the raster Plugin packages. It is not a logical GIS Plugin, registers no Cordis entry and exposes no Tools or Services.

`gis-raster-io`, `gis-raster-grid` and `gis-raster-algebra` load this Python resource through the [sandbox runner](../sandbox-runner/README.md). The runner verifies the operation module and inputs, checks the completed group read-only and owns publication. Optional Fedora license inventory reads the RPM database through Python bindings.

Resolve `@deepseek-ai/dsh-raster-runtime/runtime.py` to load the shared Python functions. The caller owns the open GDAL dataset. `iter_raster_windows` yields `(window, arrays)` in row-major order, with one 2D NumPy array per selected 1-based band. Windows use `(x, y, width, height)` and clip to the raster edges. Use `raster_metadata` for the selected bands' NoData values and `read_raster_window` for a single window. Array-backed decoders can use `iter_windows` with their own bytes-per-pixel estimate.

Pass a data window to `build_valid_mask` with its declared NoData, optional inclusive range and an integer QA window. `QARule` rejects set bits in the raw word, applies the optional bit mask, extracts an optional `(least-significant-bit offset, width)` field, and compares the resulting code to the keep values. Use `apply_valid_mask` to get a masked view or a copy filled with a NoData value.

`write_geotiff` takes `RasterMetadata` and calls a window supplier for one array per output band. The writer stages a tiled, losslessly compressed GeoTIFF with `BIGTIFF=IF_SAFER`, verifies internal metadata and pixel samples, then atomically publishes to a new path in a trusted local Linux directory. A conflicting target raises `OUTPUT_EXISTS`. Pre-publication failures clean up the stage. `verify_geotiff` also supports caller-selected sample comparisons and GDAL checksums over an explicit window.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-raster-runtime` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- This internal resource package cannot run as a standalone tool.
- Dataset reads and GeoTIFF I/O require the Python `osgeo.gdal` bindings. `iter_windows` and the NumPy mask helpers also work in array-based decoders without GDAL bindings.
- The window budget limits NumPy payloads and checks native decode block sizes separately. GDAL cache, codec scratch space and arrays retained by consumers count against the enclosing process budget.
- GeoTIFF output uses one storage type and one NoData declaration across all bands. Float NoData is stored at band precision.
