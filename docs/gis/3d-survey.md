---
description: "Inspect LiDAR, pick a location on a 3D terrain mesh, and verify leveling, traverse and satellite-positioning results."
---

# 3D point clouds and geodetic surveying

English | [中文](3d-survey.zh.md)

Inspect LiDAR and aerial imagery, prepare an interactive terrain preview, and verify leveling, traverse closure, and standalone GPS positioning outputs.

<a id="what-problems-it-solves"></a>

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and packs

Copy source files into an authorized workspace. Record the horizontal coordinate reference system (CRS), height units, and vertical datum. Have the operator verify the packs, register the inputs, and approve the output directory. [Choose and verify packs](operations.md#activate-domain-tools)

| Task | Pack and example inputs |
| --- | --- |
| Inspect LiDAR and preview terrain | Use `gis-pack-3d-pointcloud.dspack` with a compatible PDAL runtime. Register USGS 3DEP New York City LAZ and the uncompressed LAS 1.2 point-format 1 subset as separate inputs. Use a projected metre grid for the digital surface model (DSM), and a WebGL2 browser for the approved preview. |
| Adjust leveling and check a traverse | Use `gis-pack-geodesy-survey.dspack` with pinned GNU Gama. For the Stroner 1D leveling example, retain the fixed benchmark, weights, and original tolerance. Use the four-leg Jezerka example for a 2D traverse closure check. |
| Inspect GNSS observations and solve standalone GPS positions | Use the geodesy survey pack with the pinned offline GeoRinex runtime for GPS RINEX 2.11 observation inspection, such as the York station file. For single-point positioning, provision the pinned RTKLIB `rnx2rtkp` runtime and register the GPS RINEX 2.10 observation and broadcast navigation pair, such as Japan's GSI 0759 station files. |
| Inspect and reconstruct aerial imagery | Use `gis-pack-photogrammetry.dspack`. The three original Aukerman JPEGs published by OpenDroneMap are an example input. Retain their EXIF metadata. Check engine readiness before requesting reconstruction. |

In the Launcher, `gis-pack-scenario-survey-model.dspack` selects point-cloud processing and surveying. `gis-pack-scenario-aerial-reconstruction.dspack` selects photogrammetry and point-cloud processing.

<a id="ask-the-ai-directly"></a>

<a id="use-the-workbench-and-confirm-the-selection"></a>

## Process point clouds and preview a 3D mesh

1. **Inspect both registrations.** Use the approved LAZ reader for the compressed file and the dedicated LAS 1.2 inspector for the uncompressed subset. Compare point counts, bounds, and horizontal CRS with the source notes. Verify height units and vertical datum separately.
2. **Generate the DSM.** Enable point-cloud surface generation. Set bounds in the source projected metre coordinates, then choose the cell size and search radius. For the New York example, the west, south, east, and north bounds are 583,720, 4,507,520, 584,200, and 4,507,920 in EPSG:26918. Use a 4 m grid and a 6 m radius. Save the GeoTIFF and retain its checksum.
3. **Prepare the preview.** Register the DSM with its height reference before conversion to GLB. Approve the exact GLB for preview. Match the authorized GLB, local frame, origin, and units to the viewer receipt. If the viewer requests authorization, use the viewer file digest shown in the receipt. [Viewer setup](../../packages/gis/3d-web/README.md)
4. **Pick and attach a location.** Open the viewer in a WebGL2 browser, orbit or zoom, then click the surface to read local X, Y, and Z in metres. In the embedded workbench viewer, select **Attach selection** and send the message before the countdown expires.

> Inspect the registered LAZ and LAS subset, then generate a DSM from the LAZ using the supplied extent and grid settings. Prepare a browser preview of its terrain mesh.

**Expected result** · Separate inspection reports identify each source. The DSM and its checksum identify the surface used for the GLB. The preview shows an interactive mesh and returns a local hit position.

![WebGL2 terrain mesh preview with a local surface selection](../assets/manual/terrain-viewer.png)

## Inspect and reconstruct aerial imagery

1. **Inspect the original JPEGs.** Review camera metadata and EXIF for the registered images. Keep the total JPEG size within the camera inspection limit.
2. **Check overlap.** Use an approved feature matcher, when available, to find and verify correspondences between adjacent images. Treat the matches as evidence of overlap.
3. **Check and run each reconstruction stage.** Confirm that the host has an approved compatible engine and processing configuration for the requested step. Use COLMAP where configured for matching or sparse reconstruction. For a dense point cloud or drone orthophoto, select and approve the corresponding supported recipe separately, for example in OpenDroneMap.
4. **Review the outputs.** Check the input image list and engine receipt, then open each published product and check its reported coverage before delivery.

> Inspect these aerial photos and check adjacent-image overlap. List the reconstruction stages this host can run and the engine each requires.

**Expected result** · Camera inspection produces a metadata report. A matching run reports the image pairs and correspondences it could verify. A product appears only after its approved reconstruction stage completes.

## Adjust control networks and solve GNSS positions

1. **Adjust the 1D leveling network.** Use GNU Gama with one fixed height. Check the benchmark, observation weights, and source tolerance before running. Save the adjustment report with the unknown heights, residuals, and global test.
2. **Check 2D traverse closure.** Set linear, angular, and height tolerances from the survey specification. For the four-leg example, use 0.1 m, 60 arcseconds, and 0 m respectively. Run the separate closure check and save its report.
3. **Inspect observation quality.** Run the registered York RINEX 2.11 observations through the approved GeoRinex runtime. Check the scanned epochs, scan coverage, and missing observation fields.
4. **Solve single-point GPS positions.** Select the registered rover station ID and its approved RINEX 2.10 observation and navigation pair. Run offline RTKLIB and save the raw and per-epoch position reports.

> Adjust the registered leveling network and check the closed traverse against the supplied tolerances. Save both reports and flag any failed checks.

> Inspect the York observation file and run single-point positioning for the registered GSI observation and navigation pair. Save the quality report and the solved and unsolved epoch counts.

**Expected result** · The leveling and traverse runs publish separate reports. GNSS inspection publishes observation coverage. RTKLIB publishes solutions matched to observation epochs and records any unsolved epochs.

![Traverse closure and offline GPS positioning reports](../assets/manual/survey-positioning.png)

<a id="verify-deliverables-and-scientific-limits"></a>

## Verify outputs

1. **Verify the terrain products.** Reopen the DSM, match its checksum and CRS to the receipt, and record the bounds, cell size, and search radius. Compare the mesh triangle count, local frame, origin, and units with the viewer receipt.
2. **Verify the survey reports.** Check the fixed benchmark, unknown-height and observation counts, weights, and signed residuals. Compare each traverse closure value with its own tolerance, including height.
3. **Verify the GNSS reports.** Check the station ID and GPS time. Compare matched and unsolved counts with the total observed epochs. Check how much of the source the separate quality inspection scanned before interpreting missing fields.

| Metric | What it measures | How to read it |
| --- | --- | --- |
| Signed residual and maximum absolute residual | Adjusted minus observed height difference for each observation, and the largest absolute value. | Check the sign, unit, and affected observation. Review large residuals alongside the observation weights and declared tolerance. |
| 95% global test (χ²) | Tests weighted residual consistency with the a priori unit-weight variance and the network's degrees of freedom. | Check the reported two-sided result. If it fails, review the observations and weights before accepting the adjustment. |
| Linear, angular, and height closure | Horizontal offset, angular misclosure, and accumulated height difference around the closed traverse. | Compare each absolute value with its own tolerance in metres or arcseconds. |
| Scanned epochs and missing observation fields | Observation times inspected and declared satellite/code fields that were blank or zero. | Use the scanned scope when interpreting completeness. A single epoch can have multiple missing fields. |
| Solved and unsolved epochs | Observation times with and without a matched RTKLIB position. | Check both counts against the observed total. The solved fraction measures availability. |

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| LAS inspection refuses a compressed file | The dedicated LAS 1.2 inspector accepts uncompressed data. | Use the approved LAZ reader and generate a DSM before preparing a terrain preview. |
| The viewer will not open or authorize the preview | WebGL2 is unavailable or the preview approval is missing. | Open the viewer in a WebGL2 browser and match the approved GLB and viewer file digest to the receipt. |
| The surface selection expired | The attachment countdown ended before the message was sent. | Clear the old selection, pick again, and attach and send the new selection before expiry. |
| The photo task stops at the engine check | COLMAP, OpenDroneMap, or another engine required for the selected stage is unavailable or unconfigured. | Keep the camera report and any verified matches. Provision and approve the required engine and configuration before retrying. |
| Camera inspection rejects the request size | JPEGs in one request exceed 16 MiB in total. | Inspect smaller approved groups while retaining the original EXIF metadata. |
| GNSS inspection or positioning cannot start | The pinned GeoRinex or RTKLIB runtime is missing, or the registered RINEX inputs do not match the selected operation. | Provision the approved runtime and verify the station, input version, and registered observation file or observation/navigation pair. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Known limitations

- WebGL2 picking returns an intersection on a triangle mesh derived from a gridded surface. Raw LAZ returns are outside this picking mode. The dedicated LAS 1.2 inspector reports uncompressed file contents. Bounded class counts describe sampled points only. Leave unresolved CRS, height units, or vertical datum explicitly unknown.
- Camera inspection accepts at most 16 MiB of JPEGs per request. Metadata and correspondences support overlap assessment. Dense models and orthophotos require a compatible engine and an approved processing configuration. A terrain preview made from a separate DSM provides no evidence of aerial reconstruction. [Camera inspection limits](../../packages/gis/photo-camera/README.md)
- GNU Gama adjusts one fixed-datum 1D leveling network. The separate 2D traverse check evaluates closure against supplied tolerances. A passing global test or acceptable closure leaves field accuracy and benchmark stability for separate verification.
- RTKLIB single-point positioning uses standalone GPS without differential corrections. Matched solution counts describe epoch coverage. Verify positioning accuracy separately.
