---
description: "Summarize declared NDVI observations and fit a per-pixel linear slope on elapsed UTC time."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-time-series

English | [中文](README.zh.md)

## Summary

Summarize declared NDVI observations and fit a per-pixel linear slope on elapsed UTC time.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

The optional Linux x64 bundle registers one tool, `raster.time_series.summarize`. Configure a writable Session workspace and approve each `series` entry with a `declaration` and its exact `rasters` set. Every file reference has an `assets/`-relative path and SHA-256.

Use `gis-harness/ndvi-series-input@1.0` JSON with `quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`, `mask_encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Each of the 3–8 `epochs` gives a unique whole-second UTC `acquired` timestamp, `source`, `license`, `mask_source` and `ndvi` and `mask` file references. The tool sorts the epochs chronologically.

Supply the approved `series_ref`, a `min_observations` from 3 through the number of dates and a new `output` under `runs/`. Use one-band classic GeoTIFFs on the same north-up projected metre grid and pixel registration. NDVI uses Float32 physical values in [-1, 1], identity scaling and band unit `1`. Byte masks use 1 for include, 0 for exclude and 255 for unknown. Only finite, unmasked, non-NoData NDVI with quality 1 contributes. Limits are 2048 pixels per axis, 1,048,576 pixels and 12 MiB per input raster.

The result includes Byte `count.tif` with valid zero, Float32 `median.tif` and Float32 `slope.tif` in NDVI/year. Median and slope use NaN below the requested observation minimum. Ordinary least squares fits an intercept using UTC seconds scaled by 31,556,952 seconds per year. `receipt.json` uses `gis-harness/ndvi-series-receipt@1.0` and records input and output hashes, observation accounting and readback status.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approvals, grids or masks fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication.

The worker checks strictly increasing elapsed seconds before fitting. It reconciles the reopened count histogram with the finite slope and median coverage before publishing. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

## Dev Note

None.

## Model Experience

### Masked NDVI series

#### What the model sees

`raster.time_series.summarize` returns sorted UTC times, valid observation counts, fit coverage, signed slope extrema and references to GeoTIFFs and a receipt.

#### Token effect

Registration adds one declaration. The result grows with the number of dates up to the eight-date limit. Pixel arrays stay in files.

#### KV Cache effect

The tool result appends to Session history. Raster values stay in the isolated local worker.

## Known Limitations and Deferred Work

- Alignment and scientific interpretation remain unverified. Phenology, seasonal trends, significance tests, gap filling and sensor harmonization require separate work.
