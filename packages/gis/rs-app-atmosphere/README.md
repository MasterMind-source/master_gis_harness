---
description: "Summarize quality-assured AERONET 500 nm aerosol optical depth observations on one UTC day."
kind: package-bundle
---

# AERONET daily 500 nm aerosol optical depth

English | [中文](README.zh.md)

## Summary

Summarize quality-assured AERONET 500 nm aerosol optical depth observations on one UTC day.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile sets the accepted AOD range and the missing-value marker. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`gis-rs-app-atmosphere@0.1.0` registers `atmosphere.aeronet.daily_aod500`. The tool summarizes AERONET Version 3 solar direct-sun Level 2.0 observations in one UTC day at one site. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 and enable its entry. Configure a canonical absolute `workspaceRoot` and one to 32 `inputs` entries. Each entry contains a relative `assets/*.csv` path, lowercase SHA-256, AERONET `site`, and inclusive `start` and `end` dates, in UTC, from the approved download. Use the original `AOD20=1&AVG=10&if_no_html=1` response and a range of up to 32 calendar days. The Session workspace and write policy must match that root. Create `assets/` and `runs/` before invocation. [NASA download specification](https://aeronet.gsfc.nasa.gov/print_web_data_help_v3.html)

Supply the approved `input`, one UTC `day` in `YYYY-MM-DD` form, and an unused `output` of the form `runs/name`. The tool checks the direct-sun Level 2.0 all-points header, each row's quality level, site, date, instrument and observation identity. The 500 nm column is unitless. The documented `-999` code becomes null and is excluded from the arithmetic mean. Finite values from −1 through 100 are accepted as a software guard, including signed low aerosol optical depths. Neither physical clipping nor a minimum sample threshold is applied. Missing days and days without valid 500 nm measurements have distinct statuses and null statistics.

The output directory contains the selected `aod500-observations.json`, `summary.json`, and versioned `receipt.json` with the approved source identity, algorithm, counts and artifact hashes. Operations allow up to 2 MB of CSV, 10,000 file rows, and 2,048 rows for one UTC day, under a 15-second deadline. The isolated worker reads a private snapshot offline. Cancellation waits for the worker to exit. If publication wins a racing cancellation, the error identifies the committed receipt.

The tested variant uses Fedora 43 x86-64, Node 24.18.0, CPython 3.14.5 standard library, bubblewrap and GNU coreutils. AERONET public-domain data are credited to AERONET and the participating site teams. [Data use and attribution](https://aeronet.gsfc.nasa.gov/data_usage.html) · [Python license](https://docs.python.org/3/license.html)

## Dev Note

None.

## Model Experience

### Daily 500 nm aerosol optical depth

#### What the model sees

`atmosphere.aeronet.daily_aod500` returns the site, UTC day, mean and range, valid and missing counts, and artifact references.

#### Token effect

The plugin adds one tool declaration and a bounded result. Per-observation values remain in the workspace.

#### KV Cache effect

The result appends to Session history. Enabling or disabling the tool changes the declaration prefix.

## Known Limitations and Deferred Work

- The scope covers site-based solar column optical depth and an equally weighted sample mean. Satellite matchup, uniform time weighting, aerosol retrieval, cloud products, trace gases and scientific accuracy require separate validation.
