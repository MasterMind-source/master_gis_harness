---
description: "Inspect LiDAR, pick a location on a 3D terrain mesh, and verify leveling, traverse and satellite-positioning results."
---

# 3D point clouds and geodetic surveying

English | [中文](3d-survey.zh.md)

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Check what is in a laser scan, turn it into a surface you can rotate and click in a browser, and read the picked coordinates. If you have survey records, use this guide to check adjusted heights, see how far a traverse misses closure, or count how many satellite observation times produced a position. For aerial photos, start by checking what the files and installed software can support.

<a id="prepare-data-and-activate-capabilities"></a>

## ② Which pack to install and what real data to prepare

Copy the source files into an authorized workspace. Keep source notes for the horizontal coordinate system, height units and vertical datum. Have the operator verify the selected packs, register the input files and approve the output folder. [Choose and verify packs](operations.md#activate-domain-tools)

| Task | Pack and example inputs |
| --- | --- |
| Inspect LiDAR or make terrain | `gis-pack-3d-pointcloud.dspack` with a compatible PDAL runtime for USGS 3DEP New York City LAZ and the separately registered, uncompressed LAS 1.2 point-format 1 subset. Use a projected metre grid for the digital surface model (DSM). Browser picking requires WebGL2 and an approved preview asset. |
| Check survey records | `gis-pack-geodesy-survey.dspack` with pinned GNU Gama and RTKLIB. Prepare the public GNU Gama Stroner 1D leveling example with a fixed benchmark, weights and original tolerance, and the four-leg Jezerka 2D traverse derived from the Gama example. For GPS use the York RINEX 2.11 observation file for quality checks and the Japanese GSI 0759 RINEX 2.10 observation and broadcast navigation pair for single-point positioning. |
| Inspect aerial photos | `gis-pack-photogrammetry.dspack` with the three original Aukerman JPEGs published by OpenDroneMap. Keep their EXIF metadata and use at most 16 MiB of JPEGs in total per camera inspection. |

The Launcher survey modeling scenario, `gis-pack-scenario-survey-model.dspack`, selects the point-cloud and surveying packs together. The aerial reconstruction scenario, `gis-pack-scenario-aerial-reconstruction.dspack`, selects photogrammetry and point-cloud processing. For terrain setup, register the DSM with its height reference before converting it. Approve the resulting GLB for preview and use the viewer receipt to open it. [Viewer setup](../../packages/gis/3d-web/README.md)

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

These examples come from live `deepseek-flash` conversations. The English examples are translations of the recorded Chinese prompts.

### Check the scans and open a terrain preview

> These are two laser scans of part of New York City. Please inspect the compressed point cloud and the uncompressed version 1.2 point cloud and tell me their point counts and projections. The uncompressed file was registered separately. Use the dedicated inspection for that entry and double-check the point count.

> First enable the feature that makes a surface elevation map from a laser point cloud, then use the compressed file to make the map. Keep the original metre-based projection. Use 583,720 west, 4,507,520 south, 584,200 east and 4,507,920 north for the bounds. Use a four-metre grid and a six-metre search radius. Save it as runs/nyc-dsm.tif and give me the file checksum.

> Please make the New York 3D terrain mesh we just created into a preview I can rotate and zoom in a browser. When you're done, tell me in two or three sentences where it's saved and how to view it.

![WebGL2 preview of the New York terrain mesh with 23,562 verified triangles](../assets/manual/terrain-viewer.png)

### Adjust heights, check closure and solve GPS positions

> First adjust the heights from the leveling observations, and then check the four-leg closed traverse. The tolerances are 0.1 metre horizontally, 60 arcseconds angularly and zero metres in elevation. Please run the calculations and save both outputs. Tell me the number of unknown points, the largest residual, the horizontal and angular closure errors and whether any tolerance was exceeded.

> Next, check the quality of the York station observations and tell me how many observations there were and how many were missing. Then use the Japanese rover observations and broadcast navigation data to run single-point positioning. The station's registered short name is in the name of the registration note. Please save the results and tell me how many positions were solved.

![Verified closure results and offline single-point positioning with 115 of 120 epochs solved](../assets/manual/survey-positioning.png)

<a id="use-the-workbench-and-confirm-the-selection"></a>

<a id="verify-deliverables-and-scientific-limits"></a>

## ④ How to read cards, approve previews and verify outputs

1. **Compare the scan readback with your source notes.** The verified New York LAZ had 1,298,450 points and an EPSG:26918 horizontal CRS. The uncompressed subset had 450,000 points. Check the bounds and height unit separately. A bounded class sample reports only the sampled points.
2. **Open the viewer after matching its receipt.** Confirm the authorized source GLB, local frame, origin and units. If the preview requests authorization, use the displayed viewer file digest from the receipt. The New York WebGL2 preview rendered an independently checked 23,562-triangle mesh. Orbit or zoom, click the surface and read local X, Y and Z in metres. Choose **Attach selection** in the embedded workbench viewer and send it before the countdown expires.
3. **Read back both survey files.** The GNU Gama 1D leveling result had seven unknown heights, 15 observations and a maximum absolute residual of 3.84 mm. Check the fixed benchmark, signed residuals, weights and 95% global test in the adjustment report. In the separate 2D traverse check, horizontal closure was about 0.0120 m and angular closure 2.592 arcseconds, both within the stated tolerances. Also confirm the reported height closure of zero.
4. **Read the GNSS quality and position reports separately.** York's RINEX 2.11 file had 240 epochs and 10,985 missing observation fields. For the RINEX 2.10 observation and navigation pair, offline RTKLIB independently matched 115 solved positions to 120 observed epochs, leaving five unsolved. Check the station, GPS time, matched epochs and unsolved count in the saved report.

<a id="recover-from-common-errors"></a>

## ⑤ How to recover in plain language

If a photo task stalls at engine checks, keep the camera inspection and ask which reconstruction steps can actually run. This was the follow-up after checking the three original aerial photos.

> Please also check whether these three neighbouring photos have enough features in common. If you can actually match them, do it. If you can't, explain what you can check now. Please try enabling dense 3D modeling and drone orthophoto production separately and start either one if you can. Tell me directly what is missing.

COLMAP and OpenDroneMap were unavailable in the verified environment. Camera metadata and an independent host feature-matching check supported overlap between adjacent images. The run produced neither a dense reconstruction nor an orthophoto. The New York terrain came from separate elevation data. If the LAS inspection refuses a compressed file, use the approved LAZ reader and generate a DSM before opening the terrain viewer. If a selection expires, clear it, pick again and attach the new selection.

<a id="honest-boundaries-and-advanced-tips"></a>

## ⑥ Honest boundaries and advanced tips

- The terrain viewer picks an intersection on triangles made from a gridded surface. Its local coordinates describe that surface. It does not pick raw LAZ returns. The dedicated LAS 1.2 inspector covers uncompressed inputs and reports file contents. Keep the grid cell size and search radius with the result. Check horizontal CRS, height units and vertical datum separately, and leave unknown values unresolved.
- GNU Gama adjusts the fixed-datum 1D network. The 2D example checks traverse closure against supplied tolerances. A global test pass or a closure within tolerance leaves field accuracy and benchmark stability unverified. RTKLIB single-point positioning is standalone GPS, with no differential corrections.
- The 16 MiB camera limit applies to the total size of the JPEG request. Camera metadata and image correspondences can establish whether it is worth checking reconstruction. Dense models and orthophotos require a compatible engine and an approved processing configuration. [Camera inspection limits](../../packages/gis/photo-camera/README.md)
