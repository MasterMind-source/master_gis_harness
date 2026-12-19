---
description: "Extract and verify one approved GEDI L1B receive waveform."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-lidar

English | [中文](README.zh.md)

## Summary

Extract and verify one approved GEDI L1B receive waveform.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`lidar.gedi.rx_waveform` extracts one receive waveform from a deployment-approved GEDI01_B HDF5 file (VersionID 01, PGE 003). Enable the optional Cordis patch in a writable native DSH Session and supply its absolute `workspaceRoot` and `inputs`. Each input binds a declaration and its waveform file to `{path, sha256}` entries. No GIS plugin is required.

Declare `schema_id: gis-harness/gedi-rx-input@1.0`, `product: GEDI01_B`, the original granule stem, source history `source` and `license`, boolean `subset`, and waveform `{path, sha256}`. Paths start at `assets/`. The waveform basename is the granule plus `.h5` or `_sub.h5` for a subset. The HDF5 metadata must name the same original granule. Call with `input` (declaration path), `beam`, `shotNumber` (decimal string), and `output` (unused `runs/<name>`).

The run contains `waveform.csv`, `summary.json`, and `receipt.json`. The CSV contains zero-based bin indices and binary32 ADC counts represented as decimal text. The receipt records the one-based start within the supplied HDF5 vector, source quality flags, relative GPS time and its master epoch, source and output hashes, and the first and last bin coordinates as longitude, latitude, and WGS84 ellipsoidal height. Tied peaks use the first bin. Stale or degraded shots, invalid ranges, ambiguous shot IDs, and mismatched geolocation IDs are rejected. No range conversion, intermediate-bin geolocation, ground elevation, biomass, or science accuracy assessment is performed.

The pinned Linux x86-64 worker uses Bubblewrap namespaces, CPython 3.14, GDAL 3.11.5 with the HDF5 multidimensional driver, HDF5 1.14.6, PROJ 9.6.2, and NumPy 2.3.5. It receives a read-only copy of the approved HDF5 file and has no network. The initial limits are 64 MiB per HDF5 file, 1,000,000 shots per beam, 16,000,000 stored receive bins, and 4,096 bins per output.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The profile supplies return and degradation class codes, waveform sample and amplitude limits, endpoint height bounds and a minimum vertical span. An explicit selection adds the span and lower endpoint height to the report for the approved GEDI waveform.

## Dev Note

None.

## Model Experience

### GEDI receive waveform

#### What the model sees

`lidar.gedi.rx_waveform` returns source endpoints, sample statistics, quality flags, and links to the CSV and the versioned receipt.

#### Token effect

One fixed tool declaration and a bounded summary keep token use independent of the number of waveform samples.

#### KV Cache effect

Tool arguments and the summary enter Session history. The worker reads the HDF5 and stores the sample values in the local CSV.

## Known Limitations and Deferred Work

- Other GEDI releases, large granules above the file limit, and bulk extraction require separate qualification. Science status remains `UNVERIFIED`.
