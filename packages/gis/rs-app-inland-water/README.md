---
description: "Estimate point chlorophyll-a from approved inland water hyperspectral observations."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-inland-water

English | [中文](README.zh.md)

## Summary

Estimate point chlorophyll-a from approved inland water hyperspectral observations.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile supplies the cited fit, red and near-infrared wavelengths, slope and intercept. Match the declaration wavelengths and CSV column names to the selected bands. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each approval binds `declaration` and `data` files under `assets/` by path and SHA-256. The package uses the native DSH Loader, Session, sandbox policy, tools and local subprocess services. The isolated worker uses CPython 3.14.5 and its standard library without network access.

Use `gis-harness/inland-water-point-rrs-input@1.0` with `format` set to `RRS_POINT_CSV_V1`. Declare `sourceKind` (`IN_SITU_HYPERSPECTRAL_POINT` or `CONTROL`), `sampleSet`, `dataset`, `waterBodyType` (`LAKE` or `RESERVOIR`), `quantity` (`ABOVE_WATER_RRS`), `reflectanceUnit` (`sr-1`), `wavelengthsNm` (`[665,709]`), `qualitySchema` (`BINARY_SUSPECT_FLAGGED`), `license` (`CC-BY-4.0` or `CC0-1.0`), `attribution`, `source`, `originalSha256` and the exact projected `data` reference. Supply UTF-8 CSV with the ordered header `sample_id,rrs_665_sr_inv,rrs_709_sr_inv,suspect,flagged` and up to 4,096 unique sample rows and 1 MiB. Use blanks for missing Rrs or unknown quality and `0` or `1` for quality values.

Call `inland_water.chlorophyll.two_band` with the `input` declaration and a new `runs/<name>` `output`. For eligible point spectra the published Funil hyperspectral fit is `47.3 × Rrs(709)/Rrs(665) − 17.9` in µg/L. Two clear quality flags and positive Rrs at both wavelengths are required. An explicit flag takes precedence over unknown quality, missing Rrs and nonpositive values. Negative fitted concentrations receive a status and a blank estimate. The table records each sample ID, status, eligible ratio and estimated concentration. Numeric outputs use six decimal places with half-even rounding. The summary includes status counts and the min/max of estimated concentrations, or nulls if there are zero estimates. The tool publishes the table, summary and versioned receipt with input and output hashes in a single operation.

## Dev Note

None.

## Model Experience

### Two-band chlorophyll-a estimate

#### What the model sees

`inland_water.chlorophyll.two_band` returns the point-sample count, quality breakdown, applicable estimate range and local receipt references.

#### Token effect

The tool returns a fixed-size summary for any supported sample set.

#### KV Cache effect

The arguments and summary enter Session history. The input spectra and row estimates stay in local files.

## Known Limitations and Deferred Work

- The fixed Funil fit produces exploratory estimates for point spectra. Cross-lake accuracy, imagery retrieval, spectral response harmonization, atmospheric correction, adjacency effects and transferable calibration require separate evidence. Coordinate and time metadata remain with the source observations. This tool performs no coordinate transformation.
