---
description: "Compare reflectance spectra on a fixed wavelength grid."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-hyperspectral

English | [中文](README.zh.md)

## Summary

Compare reflectance spectra on a fixed wavelength grid.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional Linux bundle in a writable DSH Session workspace. For each approved input, configure an `assets/` JSON path and its SHA-256. Use a `gis-harness/reflectance-library-input@1.0` document with `grid_id`, `sensor`, `product`, `license`, `wavelength_unit` equal to `nm`, and `reflectance_unit` equal to `1`. List shared bands in increasing order using `center_nm`, positive `fwhm_nm`, and a Boolean `bad` flag. Provide a `query` and `references`, each with a distinct `id`, a `label`, `source`, and band-aligned `values`. Use numbers from 0 to 2 for relative reflectance and null for unavailable samples.

Call `spectral.match_angle` with the approved `input`, a `top` count from 1 to 10, and an unused `output` of the form `runs/name.json`. Marked bands and query nulls are removed from all comparisons. At least three bands and a nonzero query must remain. A reference with a null or zero norm on the retained set is excluded and its reason appears in the receipt. Each comparison uses the same retained bands and unweighted spectral angle in radians. Results sort by ascending angle, with exact ties ordered by ID. FWHM records the supplied passband identity.

The `gis-harness/reflectance-angle-receipt@1.0` JSON includes the full ranking, excluded references, selected indexes, source identifiers, approval hash, and execution identity. The tool result provides the top matches and receipt SHA-256. Input is bounded to 4 MiB, 512 bands and 256 references. The receipt needs a local workspace that supports exclusive renames and Linux procfs. `CANCELLED` confirms an operation stopped before publication. `OUTPUT_COMMITTED` supplies the receipt reference if publication wins cancellation. `OUTCOME_UNKNOWN` requires inspection before retry.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The sensor profile supplies wavelength bounds, optional exact band centres, excluded one-based bands and the minimum shared-band count. A pair of one-based bands requests a normalized-difference index for the query on retained bands.

## Dev Note

None.

## Model Experience

### Reflectance spectral angles

#### What the model sees

`spectral.match_angle` returns the top reference IDs, angles, retained band and reference counts, and a receipt reference.

#### Token effect

Registration adds one fixed declaration. The summary contains up to 10 matches. The full ranking and grid stay in the receipt.

#### KV Cache effect

The summary appends to Session history. Spectrum values stay in local files and the matching process.

## Known Limitations and Deferred Work

- This tool compares curated spectra on a shared grid. Wavelength resampling, spectral response convolution, image-cube processing, material classification and abundance estimation are outside the evaluated range.
