---
description: "Measure the 2.2 µm Al–OH absorption feature of an approved USGS reference spectrum."
kind: package-bundle
---

# USGS Al–OH absorption depth

English | [中文](README.zh.md)

## Summary

Measure the 2.2 µm Al–OH absorption feature of an approved USGS reference spectrum.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile pins the wavelength file and hash and specifies the channel count, shoulder and center bands, and minimum shoulder reflectance. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`gis-rs-app-geology@0.1.0` registers `geology.swir.aloh_depth`. It measures a local signed 2.2 µm absorption depth on approved USGS Spectral Library v7 mineral reference spectra convolved to the published AVIRIS-Classic 2014 sampling. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1. Set the `gis-rs-app-geology` entry to enabled and supply a canonical absolute `workspaceRoot` and one to 32 `inputs` with `path` and lowercase `sha256`. The scope requires the matching Session workspace with a write policy, an `assets/` directory and an existing `runs/` directory. Keep the original 224-channel `s07_AV14_Wavelengths_in_microns_224_ch_AVIRIS14a.txt` member under `assets/`. The exact wavelength hash and the published filename format identify the input axis.

Supply the approved `input` path and an unused `output` of the form `runs/name`. Two shoulders at zero-based channels 186 and 198 define a linear reflectance continuum. The tool reports signed depth `1 - reflectance / continuum` at channels 192 through 195, and the largest value at the earliest tied channel. A deleted value, or a shoulder below the 0.01 numerical guard, prevents a peak where support is incomplete. Valid zero reflectance remains a measurement. Peak wavelength uses the sampled center, in µm. No wavelength resampling or fitted sub-channel center is performed. [USGS library](https://pubs.usgs.gov/publication/ds1035) · [Continuum removal method](https://pubs.usgs.gov/publication/70013396)

The tool publishes `absorption.json` with the shoulders, continuum and depths, `summary.json` and a versioned `receipt.json` with input and output digests. The 16 KiB per-file bound and 15-second deadline limit the operation. Cancellation waits for worker exit. If publication wins a racing cancellation, the result supplies the committed receipt reference. A worker with uncertain exit or publication blocks subsequent calls.

The tested runtime is Fedora 43 x86-64 with Node 24.18.0, CPython 3.14.5 standard library, bubblewrap and GNU coreutils. Host tools come from system packages. The worker runs offline with private read-only input snapshots. [Python license](https://docs.python.org/3/license.html)

## Dev Note

None.

## Model Experience

### Al–OH absorption depth

#### What the model sees

`geology.swir.aloh_depth` reports the source record, sampled peak wavelength and signed depth, support status and artifact references.

#### Token effect

The declaration and bounded summary enter the model context. Full spectral samples and the receipt stay in the workspace.

#### KV Cache effect

The summary appends to Session history. Enabling or disabling the tool changes the declaration prefix.

## Known Limitations and Deferred Work

- This measurement covers laboratory reference spectra on a specific published grid. Mineral classification, abundance estimates, scene processing and geological mapping accuracy require separate evaluation. The numeric guard is a stability rule and supplies no scientific detection threshold.
