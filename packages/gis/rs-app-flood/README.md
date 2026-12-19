---
description: "Summarize Copernicus EMS published flood and flood-trace feature areas."
kind: package-bundle
---

# Copernicus EMS flood delineation area

English | [中文](README.zh.md)

## Summary

Summarize Copernicus EMS published flood and flood-trace feature areas.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile specifies the published area scale and maximum encoded area. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`gis-rs-app-flood@0.1.0` registers `flood.cems.delineation_area`. It consumes the original Copernicus EMS Rapid Mapping DEL `observedEventA` GeoJSON, sums published feature hectares for `Flooded area` and `Flood trace`, and reports geodesic areas for valid original polygons. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1, enable its entry, and configure one canonical absolute `workspaceRoot` and one to 32 `inputs`. Each approval supplies the relative `path`, lowercase SHA-256 and `acquisitions` from official product metadata. Each acquisition supplies `sensor` and UTC `acquiredAt`. Store the original file under `assets/` with its published `EMSR…_AOI…_DEL_…_observedEventA_v….json` name. Create `runs/` in the Session workspace and enable workspace writes.

Supply the approved `input` and an unused `output` such as `runs/valencia`. The reader validates the layer name, explicit CRS84 longitude-latitude axis, two-dimensional polygon structure, flood event label, known notation and bounded per-feature `area` in hectares. Published values are summed in integer millionths of a hectare. The geodesic-area column is null for topologically invalid features. Published areas remain present for those same features and the summary flags incomplete geometry QC. Empty collections return `NO_FEATURES`.

The operation emits `flood-features.json`, `summary.json` and a versioned `receipt.json` with original identity, acquisition metadata, method and file digests. Limits are 24 MB, 8,192 features, 800,000 vertices and a 30-second deadline. The worker reads a private input snapshot offline. Cancellation waits for worker exit. A cancellation that loses to publication returns a committed receipt reference. An uncertain worker or publication outcome blocks a retry.

The tested variant uses Fedora 43 x86-64, Node 24.18.0, GDAL 3.11.5, PROJ 9.6.2 with its pinned database, GEOS 3.14.1, CPython 3.14.5, bubblewrap and GNU coreutils. The package ships the backend script and version profile. Attribute the source activation and layer to the Copernicus Emergency Management Service (© European Union). [CEMS terms](https://mapping.emergency.copernicus.eu/terms-and-conditions/) · [GDAL license](https://gdal.org/en/stable/license.html)

## Dev Note

None.

## Model Experience

### Flood and flood-trace areas

#### What the model sees

`flood.cems.delineation_area` returns activation and product identifiers, separate reported areas for both classes, original-geometry QC counts and receipt references.

#### Token effect

The tool contributes one declaration and a bounded class summary. Per-feature values remain in local artifacts.

#### KV Cache effect

Tool results append to Session history. Enabling or disabling the tool changes the declaration prefix.

## Known Limitations and Deferred Work

- The output is a sum of published feature areas and can include overlaps. Geometry QC checks original polygons without changing them. Independent permanent-water masking, deduplicated footprint, flood depth, exposure and ground-truth accuracy require separate evaluation.
