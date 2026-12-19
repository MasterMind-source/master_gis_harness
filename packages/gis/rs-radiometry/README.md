---
description: "Decode approved Landsat 8 Collection 2 surface reflectance windows into Float32 GeoTIFF."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-radiometry

English | [中文](README.zh.md)

## Summary

Decode approved Landsat 8 Collection 2 surface reflectance windows into Float32 GeoTIFF.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x86-64 bundle to register `raster.radiometry.decode_surface_reflectance`. Configure a canonical Session workspace and authorized dataset entries. Each entry binds an original USGS MTL JSON, its B4 or B5 single-band GeoTIFF and an exact zero-based pixel window. Each input path is relative to `assets/` and carries a SHA-256 digest. Call the tool with a registered `dataset_ref` and unused `output_name` under a writable Session `runs/` directory.

The recipe supports Landsat 8 OLI/TIRS Collection 2 L2SP and L2SR with a 30 metre north-up WGS 84 northern UTM grid. The pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 backend cross-checks source dimensions, CRS, pixel-centre metadata and band identity. It computes dimensionless surface reflectance as `DN × 0.0000275 − 0.2` for nonzero UInt16 values. Zero fill becomes NaN NoData. Nonzero encoded values outside the nominal [0, 1] interval are preserved and counted. The window keeps the original pixel registration and native resolution.

The Host publishes `reflectance.tif`, `summary.json` and `receipt.json` together after readback and source revalidation. The GeoTIFF stores physical Float32 values with unit `1`. The receipt includes the two approved inputs, source and output grids, fill and range counts, backend build, validation status and output SHA-256 digests. Install the pinned system backend in the Fedora 43 Linux profile. The worker uses an isolated namespace and local files.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The profile declares eligible bands and MTL gain and offset. Reflectance mode decodes Level-2 surface reflectance. Radiance mode requires Level-1 MTL radiance coefficients and solar elevation, uses the profile irradiance and Earth–Sun distance, and reports top-of-atmosphere reflectance.

## Dev Note

None.

## Model Experience

### Landsat surface reflectance decoding

#### What the model sees

`raster.radiometry.decode_surface_reflectance` receives a registered band window and an output name. It returns the product, scale and offset, native grid, fill and out-of-range counts, output value range and artifact references.

#### Token effect

Registration adds a fixed declaration. Each call returns a bounded summary. Raster pixels stay in the GeoTIFF.

#### KV Cache effect

Tool results append to Session history. The local decoder does not request model input.

## Known Limitations and Deferred Work

- This recipe decodes already-produced Landsat C2 surface reflectance. Atmospheric correction, QA filtering, radiometric saturation assessment, other Landsat bands or sensors, other grids and independent physical reflectance accuracy require separate validation.
