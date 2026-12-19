---
description: "Summarize USGS MTBS training fire severity strata by published polygon area."
kind: package-bundle
---

# GIS Remote Sensing Wildfire

English | [中文](README.zh.md)

## Summary

Summarize USGS MTBS training fire severity strata by published polygon area.

## Table of Contents

- [Usage](#usage)
- [Install and configure](#install-and-configure)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile pins the source archive, projected CRS, geodatabase and fire layers and sets the feature area tolerance. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`wildfire.mtbs.severity_area` summarizes the five training severity classes in the USGS and USDA Forest Service MTBS Habitat Management 2024 archive. The supported layers are Vista (2001) and Aspen (2009), both one-year post-fire extended assessments. The tool sums the published `SHAPE_Area` attributes and checks each polygon's area in NAD83(HARN) / UTM zone 12N (EPSG:3742).

## Install and configure

Install `@deepseek-ai/dsh-gis-rs-app-wildfire` as a DSH bundle with the native Session, sandbox policy, tools and local subprocess services. The package has zero GIS plugin, tool and service dependencies. Its offline Linux x86-64 backend requires Bubblewrap with unprivileged namespaces, GNU coreutils, CPython 3.14.5, GDAL 3.11.5 OpenFileGDB, PROJ 9.6.2 and GEOS 3.14.1. Registration probes the runtime versions and verifies the PROJ database digest. Node.js 24.9+ and DSH 0.2.2-rc.1 are supported.

Keep [the original USGS ZIP](https://edcintl.cr.usgs.gov/downloads/sciweb1/shared/MTBS_Fire/downloads/Habitat_Management_2024.zip) under the configured Session workspace's `assets/` directory and create its `runs/` directory. Enable the bundle with the absolute, canonical `workspaceRoot` and approved relative `inputs` entries containing `path` and `sha256`. This release accepts the 2024 archive digest `efcc253179b44c6dc0455cac67965618a781a6cd04bbed45fdfa5c8a7b066d2b`. Credit the MTBS program. [USGS usage policy](https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits)

Call the tool in a writable Session rooted at that workspace.

```json
{"input":"assets/Habitat_Management_2024.zip","fire":"Vista","output":"runs/vista"}
```

The tool publishes `summary.json` and a versioned `receipt.json` in the new output directory. The receipt records input source history and digest, the area method, the output digest, backend versions and execution identity. Existing output directories are preserved. The input limit is 50 MB, the feature limit is 20,000, and the deadline is 30 seconds.

## Dev Note

None.

## Model Experience

### Training fire severity areas

#### What the model sees

`wildfire.mtbs.severity_area` returns the original five severity labels, projected area totals, feature counts, source identity and receipt references.

#### Token effect

One tool declaration and five summary rows enter the context. The archive and detailed polygon geometries stay in local storage.

#### KV Cache effect

The tool appends each result to Session history. Enabling or disabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- The five class labels are the training layer's own strata. Projected feature sums can include overlaps. Scientific accuracy remains unverified, and operations for active fires, creating severity maps and measuring vegetation recovery are outside this release.
