---
description: "Compute known-station two-dimensional grid setout using QGIS geometry."
kind: package-bundle
---

# Known-station local grid setout

English | [中文](README.zh.md)

## Summary

Compute known-station two-dimensional grid setout using QGIS geometry.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-survey-engineering@0.1.0` registers `survey.setout_points` for approved engineering LOCAL grid files. It reports horizontal grid distances, azimuths clockwise from grid north, and clockwise angles from an approved backsight. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested backend uses Fedora 43 x86-64 QGIS and python3-qgis 3.44.12, CPython 3.14, Bubblewrap and GNU coreutils. The package verifies the native Python binding and QGIS core library fingerprints before import. Provision QGIS through the system package manager. [QGIS planar geometry API](https://api.qgis.org/api/classQgsPointXY.html)

Enable the bundle with a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval supplies `path`, lowercase `sha256`, `crs`, `orientationRef`, `controlApproval`, `source`, `sourceVersion` and `terms`. Supply a real `runs/` directory and a Session with workspace writes. The input file is a local `assets/*.setout.json` document approved by hash.

```json
{"input":"assets/site.setout.json","output":"runs/site-setout"}
```

Input version `1` uses a station and backsight with `id`, `easting_m` and `northing_m`, a declared backsight `azimuth_rad`, and a nonempty `targets` array of such points. The file declares `crs` as a LOCAL grid identifier, `axis_order` as `E_N`, `linear_unit` as `m`, `angle_convention` as `clockwise_from_grid_north`, and `distance_type` as `grid_horizontal`. Its `orientation_ref` must match deployment approval. The file's `backsight_tolerance_rad` must lie from 1e-10 to 0.01 rad. The difference between the declared and coordinate-derived backsight azimuth must satisfy that tolerance. This is a consistency check on the approved geometry.

The profile allows up to 4,096 targets, 1 MiB of input, coordinate magnitude up to 10,000,000 m, and each sight from 0.001 to 100,000 m. Each target has a unique ID and direction and azimuth in `[0, 2π)`. Output `setout.json`, `summary.json` and `receipt.json` publish as one directory. The tool verifies forward reconstruction and identities before publication. Cancellation waits for the worker to exit. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication. `OUTCOME_UNKNOWN` blocks further work in the instance pending review.

The host recomputes each persisted distance and azimuth from the approved local-grid design and checks the relative angle and coordinate reconstruction. The result and on-disk receipt include `gis.receipt.v2` facts tied to the SHA-256 of `setout.json`.

## Dev Note

None.

## Model Experience

### Local grid setout

#### What the model sees

`survey.setout_points` returns the approved LOCAL grid, station and backsight IDs, target count, distance range, orientation consistency, first result and output references.

#### Token effect

The response size stays bounded for large target sets. Per-target output is stored in the setout file.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded result to the Session history.

## Known Limitations and Deferred Work

- The first release handles approved two-dimensional LOCAL grid coordinates with a known station and orientation. Ground distance and scale corrections, CRS changes, free stationing, elevations, alignments, sections, multi-epoch deformation and field accuracy require separate validation.
