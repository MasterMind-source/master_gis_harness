---
description: "Bracket observed USDA weekly corn planting and emergence milestones."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-agriculture

English | [中文](README.zh.md)

## Summary

Bracket observed USDA weekly corn planting and emergence milestones.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile supplies the approved state codes and report row labels. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each grants a declaration and an ordered list of 2–16 source release text files by `assets/` path and exact SHA-256. The declaration uses `gis-harness/nass-corn-progress-input@1.0`. Record publisher `USDA_NASS`, product `CROP_PROGRESS`, seasonYear, license, attribution and each report's releasedOn, source, path and sha256.

Call `agriculture.nass.corn_calendar` with `input`, the two-letter `state`, inclusive `thresholdPercent` from 1 to 100, and a new `runs/<name>` output. The worker consumes the USDA national Crop Progress plain-text layout with both corn tables and the current and previous week columns. It checks publication dates, Sunday periods, stage ordering and comparable adjacent release revisions. Documented zero and unavailable values are kept distinct. Input files are bounded to 256 KiB each.

Both stages report the last supplied valid week below the threshold and the first later supplied valid week at or above it. A seven-day interval is `BRACKETED`. A wider interval is `GAP_BOUNDED`. Missing endpoints produce `LEFT_CENSORED`, `RIGHT_CENSORED`, or `UNAVAILABLE` as appropriate. Dates are week-ending, with the lower endpoint exclusive and the upper endpoint inclusive. An omitted report widens the interval and an unavailable percentage stays blank in `observations.csv`. The result includes an immutable input identity, an observation table, a summary, and a receipt. The worker uses the CPython 3.14.5 standard library without network access.

## Dev Note

None.

## Model Experience

### Corn planting and emergence calendar

#### What the model sees

`agriculture.nass.corn_calendar` returns bounded state-level milestone intervals, published endpoint percentages, coverage counts and paths to the observations and receipt.

#### Token effect

One tool declaration and a fixed two-stage summary cover any supported release series.

#### KV Cache effect

Tool arguments and the summary enter Session history. Original report text and the observation table stay in local files.

## Known Limitations and Deferred Work

- The output describes state-level proportions reported by USDA NASS for the supplied weeks. Field-level operations, exact event dates, crop condition, stress, yield and field validation remain outside the evaluated scope.
