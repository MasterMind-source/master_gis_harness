---
description: "Convert qualified OPERA RTC gamma-zero power to decibels."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-sar

English | [中文](README.zh.md)

## Summary

Convert qualified OPERA RTC gamma-zero power to decibels.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux x64 bundle for a writable Session workspace. Each deployment `inputs` entry approves the `declaration`, `power`, and `mask` files by their `assets/` paths and SHA-256 hashes. Use a `gis-harness/opera-rtc-power-input@1.0` declaration with the file references, a zero-based `window` containing `column`, `row`, `width`, and `height`, and the `product`, lower-case `burst`, `acquired` UTC timestamp, `source`, and `license`. Give `product_family` as `OPERA_RTC_S1_V1_0`, `unit` as `1`, and `mask_encoding` as `OPERA_RTC_MASK_V1`. The default profile expects `Sentinel-1A`, `VV` and `GAMMA0_LINEAR_POWER`.

The power and per-burst mask must be self-contained classic GeoTIFFs on identical north-up, projected 30-metre pixel-area grids. Their embedded OPERA version, platform, burst and zero-Doppler start time must match the declaration. The power band is unscaled Float32 with the OPERA description for the selected polarization. Its NoData can be absent, NaN, or finite and nonpositive. The mask is Byte with NoData 255 and the OPERA mask description. Allowed mask values are 0 for clean coverage, 1 for shadow, 2 for layover, 3 for both, and 255 for fill.

Call `raster.sar.gamma0_to_db` with the approved declaration path as `input` and an unused `output` under `runs/`. Only mask value 0 with finite, positive and unmasked power becomes `10*log10(power)` in a Float32 dB GeoTIFF. Other pixels become NaN NoData. Counts are exclusive. The four nonzero mask categories take precedence, followed by missing or invalid power, then finite nonpositive power. The output retains the source CRS, native resolution and window origin. The `gis-harness/opera-rtc-db-receipt@1.0` receipt binds the input and output hashes, parameters, counts, dB range and readback.

Use Fedora 43 x86_64 with the pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime and Bubblewrap. Limits are 24 MiB per input TIFF, 8,192 source pixels per axis, 33,554,432 source pixels, and 2,048 pixels per output axis. Invalid grids, exhausted budgets and windows with no valid power fail before publication. `CANCELLED` confirms worker exit before publication. `OUTPUT_COMMITTED` supplies the receipt if publication wins cancellation. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The profile selects platform, polarization, backscatter normalization and an optional incidence range verified against raster metadata. A positive speckle radius averages valid linear-power neighbours within the requested window before conversion to decibels.

## Dev Note

None.

## Model Experience

### OPERA gamma-zero decibels

#### What the model sees

`raster.sar.gamma0_to_db` returns source identity, pixel counts, dB range, grid metadata, and artifact references.

#### Token effect

Registration adds one fixed tool declaration. Each result is a bounded summary. Pixel values stay in the GeoTIFF.

#### KV Cache effect

The summary appends to Session history. The isolated worker processes files locally.

## Known Limitations and Deferred Work

- This conversion consumes calibrated and terrain-corrected power. Radiometric calibration from raw Sentinel-1, other polarizations and platforms, speckle filtering, terrain-quality validation and InSAR remain outside the evaluated range.
