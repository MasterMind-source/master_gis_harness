---
description: "Mosaic approved orthoreferenced GeoTIFFs onto a declared grid with GDAL."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-ortho

English | [中文](README.zh.md)

## Summary

Mosaic approved orthoreferenced GeoTIFFs onto a declared grid with GDAL.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional bundle through the DSH Host to register `photo.ortho_process`. Configure an authorized Session workspace and an ordered raster set. Each set binds relative paths and SHA-256 digests, plus an explicit EPSG code, upper-left pixel corner, pixel size, width and height. Invoke the Tool with `mode: MOSAIC_GEOREFERENCED`, `dataset_ref`, and an unused `output_name`.

Inputs are two to four north-up, orthoreferenced byte GeoTIFFs in the target's projected metre CRS. The recipe accepts three-band RGB with all pixels valid, or four-band RGBA with binary alpha. RGB values of zero remain valid when alpha is opaque. The worker resamples each raster with GDAL nearest-neighbour and assigns each destination pixel to the last valid source in the declared order. Output alpha is 255 for covered cells and 0 for uncovered cells. The coverage window is the smallest pixel-aligned rectangle containing all valid cells. The result counts uncovered cells inside and outside that window separately.

GDAL 3.11.5, PROJ 9.6.2 and Python 3.14 run with a fixed PROJ database in an isolated CPU worker. The Host verifies the raster, counts and hashes before publishing `mosaic.tif`, `summary.json` and `receipt.json` together. The GeoTIFF has four byte bands, with the approved grid and a binary coverage band.

Coverage counts and the coverage window come from the reopened GeoTIFF alpha band. The `evidence` object binds those counts and the overlap count to the mosaic digest.

## Dev Note

None.

## Model Experience

### Mosaic availability and results

#### What the model sees

When the Host admits `photo.ortho_process`, the model selects an authorized set and an output name. A successful result includes the grid, coverage window, counts of uncovered cells inside and outside that window, and references to the GeoTIFF and receipt.

#### Token effect

Tool admission contributes a fixed declaration. Each call adds a bounded text result with up to four source records. Image pixels stay in the GeoTIFF.

#### KV Cache effect

Calls append their results to Session history. Changes in tool admission can change the declaration in a later request. The tool performs the GDAL operation locally and adds no independent model request.

## Known Limitations and Deferred Work

- This release covers same-CRS RGB mosaics from orthoreferenced inputs. Camera-and-terrain rectification, other resampling modes, cross-CRS mosaics, radiometric balancing and seamline optimization require separate validation. Scientific accuracy remains `UNVERIFIED`.
