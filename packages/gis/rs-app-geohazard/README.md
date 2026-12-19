---
description: "Screen reported landslides in a pinned NASA Global Landslide Catalog export."
kind: package-bundle
---

# NASA Global Landslide Catalog screening

English | [中文](README.zh.md)

## Summary

Screen reported landslides in a pinned NASA Global Landslide Catalog export.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile pins the catalog version, SHA-256, size and row count for an approved export in the supported CSV format. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`gis-rs-app-geohazard@0.1.0` registers `geohazard.landslide.inventory`. It screens a fixed NASA Global Landslide Catalog export by reported point and calendar date. Its 11,033 event records include a variety of reported triggers, with source categories and location accuracy preserved. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 and enable its entry with the native Session, sandbox policy, tools and local subprocess services. The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with the standard-library CSV parser, Bubblewrap with unprivileged user namespaces and GNU coreutils. The worker runs without network access.

Copy the [original NASA CSV](https://data.nasa.gov/docs/legacy/Global_Landslide_Catalog_Export/Global_Landslide_Catalog_Export_rows.csv) under the configured canonical `workspaceRoot` in `assets/`. Create `runs/` and enable workspace writes. Each deployment `inputs` entry contains a relative `path` and the approved SHA-256 `2c4898899dd4f373c4320e121c5b655ebb5394d431fa42e57ec4828d07d48b04`. The offline reader validates the fixed source revision, encoding, fields and geometry. NASA publishes the CSV for public access and does not specify a dataset license. The package includes code and documentation, and generated features contain factual fields with a source history receipt. [NASA data catalog](https://data.nasa.gov/dataset/global-landslide-catalog-export)

```json
{"input":"assets/Global_Landslide_Catalog_Export_rows.csv","west":80,"south":26,"east":89,"north":31,"startDate":"2015-01-01","endDate":"2015-12-31","output":"runs/himalaya"}
```

Bounds and dates are inclusive. Longitudes below the western boundary in the `east` argument indicate an antimeridian crossing. The coordinate order is longitude, latitude in CRS84. Dates retain the reported calendar day. Output includes `summary.json`, RFC 7946 `inventory.geojson` and a versioned `receipt.json` with input and output hashes. Blank source classifications become JSON null. An empty search publishes an empty FeatureCollection and returns `NO_MATCHES`.

An approved source is limited to 10 MB and 12,000 records, with a 30-second deadline. The plugin refuses existing output paths and waits for the worker to exit when cancelled. Its receipt identifies a completed publication if cancellation races the final rename.

## Dev Note

None.

## Model Experience

### Reported landslide inventory

#### What the model sees

`geohazard.landslide.inventory` returns matched report counts, category, trigger and location-accuracy groups, and references to the features and receipt.

#### Token effect

The plugin adds one tool declaration and a compact summary. Individual event points remain in the local GeoJSON.

#### KV Cache effect

Each invocation appends a tool result to Session history. Enabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- The catalog represents reports with varying coverage and location precision. Spatial bounds apply to the stored point. Location-accuracy labels give context for interpreting matches near a boundary. Hazard forecast, completeness, positional validation and classification accuracy require separate work.
