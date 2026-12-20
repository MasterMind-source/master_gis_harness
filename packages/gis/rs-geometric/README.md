---
description: "Diagnose content translation between approved same-grid GeoTIFF bands."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-geometric

English | [中文](README.zh.md)

## Summary

Diagnose content translation between approved same-grid GeoTIFF bands.

## Table of Contents

- [Usage](#usage)
- [When to use](#when-to-use)
- [Inputs, outputs, and errors](#inputs-outputs-and-errors)
- [Runtime and scope](#runtime-and-scope)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Evaluate translation candidates from two approved, same-grid continuous GeoTIFF bands. The plugin publishes five local diagnostics, a common candidate when the local estimates support one, and a versioned receipt.

Call `raster.registration.evaluate` with `reference`, `target`, `referenceBand`, `targetBand`, and `output`. Use declared `assets/*.tif` references, one-based band indices, and a new `runs/name` output.

## When to use

Use the tool for local translation evidence in comparable continuous imagery. Keep the Session workspace and deployment asset list available.

## Inputs, outputs, and errors

The deployment approves each file and band by path, SHA-256, source, license, quantity, and unit. The Session supplies an existing `runs` directory. Files must be self-contained classic GeoTIFF, 128 to 2048 pixels per dimension, at most 4,194,304 pixels and 40 MiB each. Bands support Byte, UInt16, Int16 and Float32. The north-up projected metre CRS, transform, shape, and pixel registration must agree exactly. Finite samples and embedded NoData govern support. Use continuous imagery with compatible contrast polarity.

The result reports five 32×32 gradient windows, a ±8 pixel search, normalized correlation peaks, distinct-peak margins, and local estimates. The conventional direction is `target(x+dx,y+dy)` corresponding to `reference(x,y)`. Columns increase rightward and rows downward. The common candidate requires at least three noncollinear accepted windows and maximum vector deviation of 0.75 pixel from the component median. `INSUFFICIENT_WINDOWS` and `INCONSISTENT_WINDOWS` publish diagnostics with a null common shift. Results preserve pixel registration and CRS WKT, alongside explicit unverified independent registration quality. An output consists of `diagnostic.json` and `receipt.json` with a SHA-256 binding.

`PATH_DENIED`, `GRID_MISMATCH`, `BAND_INVALID`, and `UNSUPPORTED_VALIDITY` identify fixable input failures. `CANCELLED` confirms the call stopped before publication. `OUTCOME_UNKNOWN` requires workspace reconciliation before retry. `OUTPUT_COMMITTED` directs the caller to the receipt.

## Runtime and scope

Linux x64, Fedora 43, CPython 3.14, GDAL 3.11.5, PROJ 9.6.2 (pinned proj.db), NumPy 2.3.5, Bubblewrap, and GNU coreutils. The package ships its worker and profile, and uses the operator-provisioned runtime. Native DSH tools, sessions, sandbox policy, and local subprocess are the host services. Inputs are standard files. GIS plugin dependencies are zero.

The diagnostic applies finite band calibration and checks that reported offsets agree across noncollinear windows. The result reports the accepted-window count bound to the diagnostic JSON. The tool result and receipt include `gis.receipt.v2` facts tied to the SHA-256 of the primary artifact.

## Dev Note

None.

## Model Experience

### Same-grid registration diagnostics

#### What the model sees

`raster.registration.evaluate` receives two approved bands and a new output directory. It returns five local diagnostics, the common pixel offset candidate when supported, and the references to the diagnostic and receipt.

#### Token effect

Registration adds a fixed tool declaration. Each call adds a bounded result with five windows. Raster pixels stay in the input files.

#### KV Cache effect

Results append to Session history. The local worker runs independently of model requests.

## Known Limitations and Deferred Work

- The fixed five-window diagnostic covers translation candidates. ENVI, masks beyond embedded NoData, rotation/scale fitting, resampling, RPC/DEM orthorectification, and external checkpoint accuracy remain outside this release.
