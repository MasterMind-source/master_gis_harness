---
description: "Mosaic approved orthoreferenced GeoTIFFs onto a declared grid with GDAL."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-photo-ortho

Enable the optional bundle through the DSH Host to register `photo.ortho_process`. Configure an authorized Session workspace and an ordered raster set. Each set binds relative paths and SHA-256 digests, plus an explicit EPSG code, upper-left pixel corner, pixel size, width and height. Invoke the Tool with `mode: MOSAIC_GEOREFERENCED`, `dataset_ref`, and an unused `output_name`.

Inputs are two to four north-up, orthoreferenced byte GeoTIFFs in the target's projected metre CRS. The recipe accepts three-band RGB with all pixels valid, or four-band RGBA with binary alpha. RGB values of zero remain valid when alpha is opaque. The worker resamples each raster with GDAL nearest-neighbour and assigns each destination pixel to the last valid source in the declared order. Output alpha is 255 for covered cells and 0 for uncovered cells.

GDAL 3.11.5, PROJ 9.6.2 and Python 3.14 run with a fixed PROJ database in an isolated CPU worker. The Host verifies the raster, counts and hashes before publishing `mosaic.tif`, `summary.json` and `receipt.json` together. The GeoTIFF has four byte bands, with the approved grid and a binary coverage band.

## Model Experience

The model chooses one authorized set and an output name. It receives the grid, coverage and product references. Source pixels stay outside the prompt.

## Known Limitations and Deferred Work

This release covers same-CRS RGB mosaics from orthoreferenced inputs. Camera-and-terrain rectification, other resampling modes, cross-CRS mosaics, radiometric balancing and seamline optimization require separate validation. Scientific accuracy remains `UNVERIFIED`.
