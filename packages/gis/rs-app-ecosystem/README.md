---
description: "Summarize quality-screened FLUXNET2015 daily net ecosystem carbon exchange."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-ecosystem

English | [中文](README.zh.md)

## Summary

Summarize quality-screened FLUXNET2015 daily net ecosystem carbon exchange.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

Use `minQualityPercentFloor` to require a minimum value for the caller’s quality cutoff. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each approval binds `declaration` and `data` files under `assets/` by `path` and `sha256`. The tool uses DSH Session, sandbox policy, tools and local subprocess services. The isolated worker uses CPython 3.14.5 and its standard library.

The declaration uses `gis-harness/fluxnet-daily-nee-input@1.0` with product `FLUXNET2015_FULLSET_DD`, `site`, `startYear`, `endYear`, `fileVersion`, `variable` (`NEE_VUT_REF`), `dailyUnit` (`gC m-2 d-1`), `qualityVariable` (`NEE_VUT_REF_QC`), `timeBasis` (`LOCAL_STANDARD_TIME`), `signConvention` (`POSITIVE_TO_ATMOSPHERE`), `missingValue` (`-9999`), `license`, `attribution`, `source` and `data`. Retain the published `FLX_<site>_FLUXNET2015_FULLSET_DD_<startYear>-<endYear>_<fileVersion>.csv` filename and UTF-8 CSV header. The parser requires `TIMESTAMP` in `YYYYMMDD`, `NEE_VUT_REF` and `NEE_VUT_REF_QC`. It accepts up to 16 MiB and 23,000 rows, with distinct ascending dates within the declared years.

Call `ecosystem.fluxnet.daily_nee` with `input`, inclusive `startDate` and `endDate` in `YYYY-MM-DD`, `minQualityPercent` from 0 to 100, and a new `runs/<name>` output. The window spans up to 366 days. The published daily QC fraction includes measured and good-quality gap-filled subdaily values. An observed day is included when both variables are available and QC meets the cutoff. `daily-nee.csv` preserves the parsed daily values, ISO dates and inclusion status. A missing date, missing NEE, missing QC and low QC have distinct status codes. When both values are missing, the row is marked `MISSING_NEE`.

The summary gives coverage and the sum over included days in `gC m-2`. `netGCarbonPerM2` and a signed flux direction require complete coverage. A positive net exchange represents release to the atmosphere, a negative value represents uptake and exact zero is reported separately. Both totals use exact decimal strings or `null`. The tool publishes the CSV, summary and versioned receipt with input and output hashes in a single operation.

## Dev Note

None.

## Model Experience

### Daily net ecosystem carbon exchange

#### What the model sees

`ecosystem.fluxnet.daily_nee` returns a compact daily-window summary with signed totals, the coverage counts and receipt references.

#### Token effect

One tool declaration and a fixed-size summary cover windows of 1 to 366 days.

#### KV Cache effect

The arguments and summary enter Session history. The source CSV and row-level output stay in local files.

## Known Limitations and Deferred Work

- The result describes an approved tower product and window. New gap filling, spatial extrapolation, uncertainty propagation, GPP, independent field validation and scientific accuracy estimates remain outside this release.
