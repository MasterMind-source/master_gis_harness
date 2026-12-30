---
description: "Compute NDVI or McFeeters NDWI from approved physical reflectance."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-spectral

English | [中文](README.zh.md)

## Summary

Compute NDVI or McFeeters NDWI from approved physical reflectance.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional bundle with the [shared runner](../sandbox-runner/README.md) in a writable Session workspace with an approved asset list. Each asset binds a GeoTIFF under `assets/`, `data/` or `runs/` and a JSON declaration under `assets/` or `data/` by path and SHA-256. The `gis-harness/surface-reflectance-input@1.0` declaration binds the same raster path and digest, quantity `SURFACE_REFLECTANCE`, unit `1`, encoding `PHYSICAL_VALUES`, pixel QA `UNVERIFIED`, source, license, sensor, and red/NIR or green/NIR band indices and wavelength ranges in nanometres.

Call `raster.spectral_index` with `input`, `index: NDWI_MCFEETERS`, `formulaVersion: mcfeeters-1996-v1`, distinct one-based `bandMap.green` and `bandMap.nir` values, and a new `output` directory under `runs/`. The roles must match the approved declaration and source band descriptions `green` and `nir`.

For NDVI, request `index: "ndvi"` with physical Float32 `red` and `nir` bands and matching declaration roles. The optional formula version is `ndvi-v1`. The output `ndvi.tif` preserves the input grid and masks invalid pairs and denominators with magnitude below 1e-6. Decode and mask the source before approving its reflectance declaration.

Use an internally georeferenced classic GeoTIFF on a north-up projected metre grid. Bands must be Float32 physical values with unit `1` and identity scaling. Embed NoData or an internal GDAL validity mask when needed. Input limits are 4096 pixels per axis, 16,777,216 pixels total, 160 MiB per GeoTIFF, and 16 KiB per declaration. The NDVI or NDWI output GeoTIFF is limited to 80 MiB (83,886,080 bytes).

The worker computes `(green - nir) / (green + nir)` in bounded two-dimensional tiles, then writes Float32 `ndwi.tif` on the source grid. An invalid input in either band or an absolute denominator at most 0.000001 produces NaN. Finite signed reflectance participates in the formula. Values outside the nominal input and output intervals are retained and counted. An all-invalid window has null extrema. The host publishes the raster with `summary.json` and a versioned `receipt.json` after tiled readback.

The bundle uses the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14, and NumPy 2.3.5 runtime. `DECLARATION_INVALID` identifies incomplete or mismatched source history. `UNIT_INVALID` identifies encoded or undeclared values. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

The worker checks the index and band pairing, then counts finite and out-of-range values from the reopened index raster. The tool result and receipt include `gis.receipt.v2` facts tied to the primary artifact’s SHA-256 from the sandbox output scan.

Use a workspace-relative path, a full `gis_format_decode` receipt, or a compact GeoTIFF reference in `input`. A compact reference carries `artifact_kind: "geotiff"` and one `path`/`sha256` pair, either directly or in `files[0]`. The recipe verifies the file digest before using it and records the verified reference and decoder metadata in `decodedSources`. Existing data approvals and scientific input requirements apply. Deployment config can set `memoryTierGiB` to 1, 2 or 4 and `stagingBytes` to a positive integer for the sandbox runner.

For a custom spectral index, call `gis_extension_run_operator` with `capability_tag: "rs.spectral"` to select a unique approved operator. When choosing an approved `extension_id` for this tag, omit `capability_tag`. Pass `snapshot_id` to pin the version, map the decoded artifact paths to aliases in `inputs`, and supply algorithm settings in `params`.

## Dev Note

None.

## Model Experience

### NDVI and McFeeters NDWI

#### What the model sees

`raster.spectral_index` returns the named formula, observed range, invalid counts, validation status and references to the index and receipt.

#### Token effect

Registration contributes a fixed tool declaration. Results are bounded and raster samples stay in the GeoTIFF.

#### KV Cache effect

Tool results append to Session history. The isolated worker uses local files.

## Known Limitations and Deferred Work

- This release covers NDVI and McFeeters NDWI on declared physical reflectance. Other indices, spectral profiles, RGB composites, encoded DN, reprojection, external QA and independent water classification validation are outside the supported scope.
