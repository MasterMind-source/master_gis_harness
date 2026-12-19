---
description: "Compare coast acquisition tides using approved NOAA CO-OPS water levels."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-coastal-ocean

English | [中文](README.zh.md)

## Summary

Compare coast acquisition tides using approved NOAA CO-OPS water levels.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile can tighten row and byte limits and set the sampling interval for control data. Verified NOAA declarations use six-minute observations. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy this Linux x86-64 package with an absolute `workspaceRoot` and one or more `inputs` approvals. Each entry binds `declaration` and `data` JSON files under `assets/`, by exact path and SHA-256. The plugin uses native DSH Session, sandbox policy, tools and local subprocess services. A CPython 3.14.5 standard-library worker runs without network access.

The declaration uses `gis-harness/coops-water-level-input@1.0`. Set `sourceKind` to `NOAA_COOPS_DATA_API`, `product` to `water_level`, `stationId` to the seven-digit CO-OPS ID, `datum` to `MLLW`, `datumEpoch` to the published nineteen-year epoch, `intervalMinutes` to `6`, `timeBasis` to `UTC`, and `levelUnit` to `m`. Bind `data`, `license` (`US_PUBLIC_DOMAIN`), `attribution` and the original NOAA query as `source`. That query must specify the same station, product and datum and request metric JSON in GMT. Local control fixtures use `CONTROL`, `CC0-1.0` and a `urn:gis-harness:coastal-control:` source. The worker checks the original response shape, station, a 1 MiB input limit, and at most 7,440 ascending records on the six-minute grid.

Call `coastal_ocean.tide.compare` with the `input` declaration, `firstUtc` and `secondUtc` as ISO timestamps with Z, seconds and optional microseconds, `maxDeltaMm` as an inclusive whole-millimetre threshold, and a new `runs/<name>` path in `output`. Each instant returns an exact gauge level or a linear interpolation between adjacent observations six minutes apart. Eligibility requires a finite level, verified quality `v` and all four verified flags clear. An out-of-range instant, series gap, preliminary or inferred record, missing level, or unknown flags yields an explicit match state with a null level. The tool never extrapolates or substitutes predictions.

When both levels are available, the tool compares the absolute unrounded difference against `maxDeltaMm` and reports the signed difference as second minus first. The displayed levels and differences are metre strings rounded half-even to six decimal places. The product includes candidate gauge endpoints and their quality flags. The summary and versioned receipt bind input data, request and output identities.

## Dev Note

None.

## Model Experience

### Gauge tide comparison

#### What the model sees

`coastal_ocean.tide.compare` returns station and datum, the two match states and levels, the gauge difference, and product and receipt references.

#### Token effect

The tool returns a fixed-size comparison for any supported gauge series.

#### KV Cache effect

The request and comparison enter Session history. Original gauge observations and the endpoint proof stay in local files.

## Known Limitations and Deferred Work

- The tool evaluates one gauge and its declared tidal datum. A threshold pass establishes gauge-level similarity for the requested instants. Offshore water levels, gauge-to-pixel transfers, shoreline motion, a tidal datum transform, and scientific accuracy at the image footprint require separate evidence.
