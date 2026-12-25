---
description: "Process LiDAR point clouds, pick coordinates on a WebGL2 3D terrain mesh, inspect aerial imagery, and verify leveling, traverse, and GNSS outputs."
---

# 3D Point Clouds and Geodetic Surveying

English | [中文](3d-survey.zh.md)

<a id="what-problems-it-solves"></a>

This manual covers **Pillar 2 (3D & Surveying Operators)** and **Pillar 5 (Open-Source Geospatial Engines)**: LiDAR/LAZ inspection and DSM generation, WebGL2 3D mesh picking, aerial photogrammetry checks (COLMAP / OpenDroneMap), leveling adjustment (GNU Gama), traverse closure, and GNSS positioning (GeoRinex / RTKLIB).

**Contents**

- [Prerequisites and integrated packs](#prepare-data-and-activate-capabilities)
- [Point clouds and 3D terrain preview](#ask-the-ai-directly)
- [Aerial imagery inspection and reconstruction](#aerial-imagery-reconstruction)
- [Control network adjustment and GNSS positioning](#control-network-and-gnss)
- [Output verification](#verify-deliverables-and-scientific-limits)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and integrated packs

Copy source files into an authorized workspace and record horizontal CRS, height units, and vertical datum. Have the operator verify integrated packs, register inputs, and approve output folders. [Pack selection](operations.md#activate-domain-tools)

| Task | Signed integrated pack & example inputs |
| --- | --- |
| Point clouds and 3D preview | `gis-pack-3d-pointcloud.dspack` with compatible PDAL — USGS 3DEP NYC LAZ and uncompressed LAS 1.2 (point-format 1) subset, projected metre DSM grid, and WebGL2 browser. |
| Leveling and traverse checks | `gis-pack-geodesy-survey.dspack` with pinned GNU Gama — Stroner 1D leveling (fixed benchmark, weights, tolerance) and 4-leg Jezerka 2D traverse closure. |
| GNSS quality & standalone GPS | `gis-pack-geodesy-survey.dspack` with pinned GeoRinex (York RINEX 2.11) and RTKLIB `rnx2rtkp` (GSI 0759 RINEX 2.10 observation + navigation pair). |
| Aerial imagery & reconstruction | `gis-pack-photogrammetry.dspack` — three original Aukerman JPEGs with EXIF intact; verify engine readiness before reconstruction. |

Launcher scenario shortcuts: `gis-pack-scenario-survey-model.dspack` combines point-cloud and surveying integrated packs; `gis-pack-scenario-aerial-reconstruction.dspack` combines photogrammetry and point-cloud integrated packs.

<a id="ask-the-ai-directly"></a>

<a id="use-the-workbench-and-confirm-the-selection"></a>

## Point clouds and 3D terrain preview

1. **LAZ/LAS inspection.** Inspect compressed LAZ with the LAZ reader and uncompressed LAS 1.2 with the dedicated LAS inspector; compare point counts, bounds, and CRS against source metadata.
2. **DSM generation.** Generate a projected metre DSM (e.g., `EPSG:26918`, 583,720–584,200 m E, 4,507,520–4,507,920 m N, 4 m grid, 6 m radius) and retain its checksum.
3. **WebGL2 mesh preview.** Register the DSM with its height reference, convert to GLB, approve the exact GLB digest, and match frame/origin/units to the viewer receipt. [Viewer setup](../../packages/gis/3d-web/README.md)
4. **3D surface picking.** Orbit/zoom in WebGL2, click the mesh to read local X/Y/Z in metres, and click **Attach selection** before the countdown expires.

> Inspect the registered LAZ and LAS subset, then generate a DSM from the LAZ using the supplied extent and grid settings. Prepare a browser preview of its terrain mesh.

**Expected result.** Separate inspection reports, checksummed DSM, and an interactive WebGL2 terrain preview returning local surface coordinates.

![WebGL2 terrain mesh preview with a local surface selection](../assets/manual/terrain-viewer.png)

<a id="aerial-imagery-reconstruction"></a>

## Aerial imagery inspection and reconstruction

1. **Camera inspection.** Inspect EXIF and camera metadata within the 16 MiB per-request JPEG limit.
2. **Overlap matching.** Run an approved feature matcher to verify adjacent-image correspondences as overlap evidence.
3. **Engine-checked reconstruction.** Confirm host engine readiness per stage: COLMAP for matching/sparse reconstruction, or an approved OpenDroneMap recipe for dense clouds/orthophotos.
4. **Product review.** Check input lists, engine receipts, and output coverage before delivery.

> Inspect these aerial photos and check adjacent-image overlap. List the reconstruction stages this host can run and the engine each requires.

**Expected result.** Camera metadata report, verified match pairs where available, and explicit stage/engine readiness.

<a id="control-network-and-gnss"></a>

## Control network adjustment and GNSS positioning

1. **1D leveling adjustment.** Run GNU Gama with one fixed benchmark, verified weights, and declared tolerance; save unknown heights, residuals, and global test results.
2. **2D traverse closure.** Run closure verification against project tolerances (e.g., 0.1 m linear, 60″ angular, 0 m height).
3. **GNSS quality inspection.** Inspect RINEX 2.11 observations via pinned GeoRinex for scanned epochs, coverage, and missing fields.
4. **Single-point GPS solution.** Run offline RTKLIB on the registered RINEX 2.10 observation/navigation pair and save raw and per-epoch position reports.

> Adjust the registered leveling network and check the closed traverse against the supplied tolerances. Save both reports and flag any failed checks.

> Inspect the York observation file and run single-point positioning for the registered GSI observation and navigation pair. Save the quality report and the solved and unsolved epoch counts.

**Expected result.** Separate leveling, traverse, GNSS quality, and RTKLIB epoch-solution reports.

![Traverse closure and offline GPS positioning reports](../assets/manual/survey-positioning.png)

<a id="verify-deliverables-and-scientific-limits"></a>

## Output verification

1. **Terrain products.** Match DSM checksum/CRS and mesh triangle count, frame, origin, and units against receipts.
2. **Surveying reports.** Check fixed benchmark, unknown/observation counts, weights, signed residuals, and each traverse closure tolerance.
3. **GNSS reports.** Check station ID, GPS time, solved vs. unsolved epoch ratios, and scanned observation scope.

| Metric | Meaning | Reading guide |
| --- | --- | --- |
| Signed / max absolute residual | Adjusted minus observed height difference and largest magnitude. | Inspect sign, unit, weights, and declared tolerance. |
| 95% global test (χ²) | Weighted residual consistency vs. unit-weight variance and DOF. | If failed, audit observations and weights before accepting. |
| Linear / angular / height closure | Closed traverse offsets in metres or arcseconds. | Compare each absolute value against its own tolerance. |
| Scanned epochs & missing fields | Inspected epochs and blank/zero satellite/code fields. | Interpret completeness strictly within the scanned scope. |
| Solved / unsolved epochs | Observed epochs with and without RTKLIB positions. | Compare against total epochs to gauge availability. |

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| LAS inspector refuses compressed file | Dedicated LAS 1.2 inspector accepts uncompressed data only. | Use the approved LAZ reader and generate a DSM first. |
| Viewer refuses to open or authorize | Missing WebGL2 or unapproved GLB digest. | Use a WebGL2 browser and match approved GLB and viewer digests to the receipt. |
| Surface selection expired | Attachment countdown elapsed before send. | Clear selection, pick again, and send before expiry. |
| Aerial task stops at engine check | Required COLMAP / OpenDroneMap engine unconfigured. | Retain camera/match reports and provision the required engine before retrying. |
| Camera inspection rejects size | Request JPEGs exceed 16 MiB total. | Split into smaller groups while retaining EXIF. |
| GNSS tool cannot start | Missing GeoRinex/RTKLIB runtime or mismatched RINEX pair. | Provision the pinned runtime and verify station ID and RINEX version/pair. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries

- **3D picking scope.** WebGL2 picking intersects the gridded triangle mesh (not raw LAZ returns); leave unresolved CRS, height units, or vertical datum explicitly unknown.
- **Photogrammetry scope.** Camera inspection caps requests at 16 MiB; dense models and orthophotos require a configured engine (an independent DSM mesh is not evidence of aerial reconstruction). [Camera inspection limits](../../packages/gis/photo-camera/README.md)
- **Surveying & GNSS scope.** GNU Gama runs 1D fixed-datum leveling; RTKLIB runs standalone GPS without differential corrections. Verify field accuracy and benchmark stability independently. [Back to overview](../../README.md)
