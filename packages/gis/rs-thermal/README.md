---
description: "Decode Landsat surface temperature and its quality-filtered uncertainty."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-thermal

English | [中文](README.zh.md)

## Summary

Decode Landsat surface temperature and its quality-filtered uncertainty.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle in a writable DSH Session workspace. Each deployment `inputs` entry approves the `declaration`, `temperature`, `uncertainty`, `quality` and `metadata` files by `assets/` path and SHA-256. Use a `gis-harness/landsat-temperature-input@1.0` declaration with `product_family` equal to `LANDSAT_8_C2_L2SP`, `source`, `license`, file references for the original `ST_B10`, `ST_QA`, `QA_PIXEL` and MTL JSON, and an approved zero-based pixel `window` with `column`, `row`, `width`, and `height`.

Source rasters are single-band classic GeoTIFFs. They share the original north-up, WGS 84 northern UTM 30-metre pixel-point grid and match the original MTL dimensions, product identity and filenames. ST_B10 uses UInt16 with NoData 0, ST_QA uses Int16 with NoData −9999, and QA_PIXEL uses UInt16. The decoder checks the official temperature coefficients and the source grid before reading the approved window.

Call `raster.thermal.decode_surface_temperature` with the approved declaration as `input`, temperature `unit` of `K` or `C`, an inclusive `maxUncertaintyCentiK` from 0 to 32767, and an unused `output` under `runs/`. In order, the tool excludes QA_PIXEL fill, flags in bits 1–5, absence of the clear bit, temperature fill, missing or negative ST_QA, and ST_QA above the limit. QA_PIXEL water remains eligible. Valid temperatures use `DN * 0.00341802 + 149` kelvins. Celsius subtracts 273.15. The reported uncertainty always uses `ST_QA * 0.01` kelvins.

The tool publishes `temperature.tif` and `uncertainty.tif` as Float32 on the approved native-grid window with the same NaN mask. The `gis-harness/landsat-temperature-receipt@1.0` JSON records the original product and algorithm, units, formulas, counts, ranges, pixel window and verified hashes. The controlled Fedora 43 runtime uses GDAL 3.11.5, PROJ 9.6.2, CPython 3.14, NumPy 2.3.5 and Bubblewrap. Each input raster is limited to 128 MiB and the output window to 2,048 pixels per axis. An empty eligible window fails before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when publication wins cancellation. Inspect the workspace after `OUTCOME_UNKNOWN`.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The thermal profile supplies temperature and uncertainty calibration. Brightness temperature and emissivity correction require the metadata field `PROFILE_INPUT_QUANTITY` with value `SPECTRAL_RADIANCE_W_M2_SR_UM` and matching band 10 K1 and K2 constants. Those modes retain the source QA uncertainty without propagation through the temperature formulas.

## Dev Note

None.

## Model Experience

### Surface temperature and uncertainty

#### What the model sees

`raster.thermal.decode_surface_temperature` returns the product, source algorithm, temperature and uncertainty ranges, exclusion counts and output paths.

#### Token effect

Registration adds one fixed declaration. Pixel arrays stay in GeoTIFFs and the summary is bounded.

#### KV Cache effect

The bounded summary appends to Session history. The isolated backend reads and writes local rasters.

## Known Limitations and Deferred Work

- The decoder consumes the USGS Level-2 temperature estimate and its reported uncertainty. Other sensors, thermal-radiance and brightness-temperature inversion, emissivity or atmospheric recalculation and independent ground validation remain outside the evaluated range.
