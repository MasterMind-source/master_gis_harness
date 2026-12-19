---
description: "Summarize published GHSL built-up surface within one native grid window."
kind: package-bundle
---

# GHSL built-up surface

English | [中文](README.zh.md)

## Summary

Summarize published GHSL built-up surface within one native grid window.

## Table of Contents

- [Usage](#usage)
- [Deploy](#deploy)
- [Invoke](#invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Set the optional plugin config `assetRegistryRoot` to the registry directory. Install and activate a `dataset-profile` pack using the [bundled profile](src/backend-profile.json) as a template. Pass `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest` together. Omit these fields to use the digest-pinned bundled profile.

The profile specifies tile resolution, cell area and the UInt32 NoData value on the supported projection. The host and isolated worker verify the same snapshot digest and profile bytes before computation. An explicit selection records `datasetProfile` in the native receipt. A missing or changed snapshot, undeclared fields, executable values and unsafe paths stop the call before publication.

`gis-rs-app-urban@0.1.0` registers `urban.ghsl.built_surface` for 2020 total built-up surface from the European Commission Joint Research Centre's GHS-BUILT-S R2023A V1.0 1 km World Mollweide GeoTIFF tiles. The package uses DSH Session, sandbox policy, tools and local subprocess services. GIS plugin package, tool and service dependencies are zero.

## Deploy

Install the package and select its bundle in a DSH 0.2.2-rc.1 profile. Enable the disabled-by-default `gis-rs-app-urban` entry with a canonical absolute `workspaceRoot` and `inputs` containing one to 32 approved tiles. Create the workspace's `assets/` and `runs/` directories before invocation. Each approval supplies the original tile's relative `path`, lowercase `sha256` and `grid` with `originX`, `originY`, `width` and `height`. Get these from a trusted copy of the original JRC member. The Session's working directory and resolved policy root must match the deployment workspace and permit writes.

```yaml
- id: gis-rs-app-urban
  disabled: false
  config:
    workspaceRoot: /srv/dsh/ghsl
    inputs:
      - path: assets/GHS_BUILT_S_E2020_GLOBE_R2023A_54009_1000_V1_0_R4_C19.tif
        sha256: <lowercase SHA-256 of the TIFF member>
        grid: { originX: -41000, originY: 6000000, width: 1000, height: 1000 }
```

The tested `fedora43-x64-gdal-3.11.5` variant uses Fedora 43 x86-64, CPython 3.14.5, GDAL 3.11.5 with built-in GTiff and PROJ 9.6.2 with its pinned database. It also requires bubblewrap and GNU coreutils with exclusive no-copy rename support. Deploy the host dependencies from their system packages. The npm package ships the worker and its version profile. [GDAL license](https://gdal.org/en/stable/license.html) · [PROJ license](https://proj.org/en/stable/about.html) · [Python license](https://docs.python.org/3/license.html)

## Invoke

Supply the approved relative `input`, zero-based `row` and `column` of the window's top-left cell, positive `width` and `height`, and an unused `output` of the form `runs/name`. Bounds are 16,384 whole cells, 8 MB per input, and 30 seconds to prepare the result. The GeoTIFF must match the approval's SHA-256, grid, ESRI:54009 projection, 1 km PixelIsArea transform and UInt32 encoding with NoData 4294967295. The worker uses a read-only snapshot and runs with isolated network, fixed paths, disabled sidecar reads and resource limits.

The tool writes `built-surface.json` with the window transform and top-left row-major square metres, `summary.json` with counts and areas, and `receipt.json` with source, method, execution, checks and output hashes. NoData cells are `null`, while zero records a covered cell with no built-up surface. Each cell is 1,000,000 m² in the equal-area grid. The built fraction divides the sum by valid cell area. Coverage divides valid cells by all requested cells. If every cell is missing, built area and built fraction are `null`. Results publish only after readback to a new directory. Cancellation waits for worker exit. A cancellation racing publication may return a receipt pointer if outputs committed.

The source epoch is a published model estimate. Attribution is to Pesaresi and Politis, European Commission Joint Research Centre. Outputs subset and summarize the original cells. [Product documentation](https://human-settlement.emergency.copernicus.eu/ghs_buS2023.php) · [Dataset DOI](https://doi.org/10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

## Dev Note

None.

## Model Experience

### GHSL built-up surface

#### What the model sees

`urban.ghsl.built_surface` returns counts, areas, fractions, status and artifact references, or a bounded error.

#### Token effect

The profile adds one tool schema and a fixed-size result. Cell values stay in a workspace artifact.

#### KV Cache effect

The request and summary enter Session history. Enabling or disabling the tool changes the tool-schema prefix.

## Known Limitations and Deferred Work

- The initial variant covers 2020 total built-up surface on one native tile at a time. Geographic clipping, cross-tile aggregation, other epochs, impervious-surface estimation, urban morphology, heat-island analysis and scientific accuracy assessment are outside the tested scope.
