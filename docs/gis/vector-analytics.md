---
description: "Find settlements near the Minjiang, count buildings by New York parcel, and compare spatial statistics that use the same data and validation rules."
---

# Urban vector analysis, spatial statistics and cross-run comparison

English | [中文](vector-analytics.zh.md)

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Find the settlements closest to a river, count the buildings that touch each city parcel, or check whether rainfall observations cluster in space. You can pick a result on the map, ask about its source record, and compare results from runs that used the same analysis rules.

**Contents**

- [What this guide helps you do](#what-problems-it-solves)
- [Which packs to install and what data to prepare](#prepare-data-and-activate-capabilities)
- [What to tell the assistant directly](#ask-the-ai-directly)
- [How to read cards, review approvals, and verify outputs](#use-the-workbench-and-check-results)
- [How to recover in plain language](#recover-from-common-errors)
- [Boundaries and advanced tips](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## ② Which packs to install and what data to prepare

Open the workbench in an authorized, writable workspace. Use closed GeoPackages with no pending edits, keep Chinese names in UTF-8, and use a projected coordinate reference system (CRS) in metres for buffers and areas. Keep source files and new results in separate locations inside the workspace. [Workbench setup and host requirements](operations.md#choose-and-verify-packs)

| Task | Signed pack archive | Public data to prepare |
| --- | --- | --- |
| Minjiang corridor vector processing | `gis-pack-vector-data.dspack` | Use OpenStreetMap waterways, railway, stations and settlements from the Sichuan Minjiang–Dujiangyan–Chengdu-Kunming corridor, and the prepared sub-basin polygons. Keep the Minjiang main stem in a separate layer and align the data to `EPSG:32648`. |
| Lower Manhattan parcel mapping | `gis-pack-scenario-parcel-map.dspack` with the vector-data and cartography packs it references | Prepare NYC Open Data parcels and building footprints clipped to the same study area in `EPSG:26918`. Use a working PyQGIS/GDAL renderer and Chinese fonts to produce the map shown here. |
| Precipitation statistics | `gis-pack-spatial-analytics.dspack` | Prepare the 42 NOAA GHCN-Daily stations for 24 January 2024, a projected point layer in `EPSG:26918` and the station polygons used to define neighbors. Retain the station IDs and daily precipitation in millimetres. |

Use local files for these examples. To query an existing PostGIS source, have the administrator configure and authorize it separately and verify its CRS and feature IDs against the local extraction. [Pack activation](operations.md#activate-domain-tools)

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

These are English translations of real V12 `deepseek-flash` requests. The Chinese guide gives the original wording. Use the example that matches your prepared layers.

**Check the Sichuan layers before overlaying them**

> Start with a data check. The workspace has waterways, railway, stations, settlements, and sub-basins. Please check each layer for a common coordinate system in metres and for empty or invalid geometries. Check the topology of the waterways and sub-basin boundaries as well. Just inspect and report, without converting formats or changing the originals.

> Next, mark out one kilometre on each side of the Minjiang main stem. I separated the main stem from the original waterways and left it beside the original data. Please use an actual spatial overlay to find settlements or stations in that strip. Save a separate dataset with the locations, keep the original Chinese place names and coordinates in metres, and tell me the count.

> Now assign the settlements their sub-basin IDs, based on where each settlement falls, and save a new dataset with their locations. Keep the Chinese place names and the original coordinates in metres. Give me a simple count of named settlements by sub-basin. Count any unmatched points separately.

![The Sichuan vector-processing session lists the saved outputs and summarizes the result](../assets/manual/sichuan-vector-processing.png)

**Count building contacts and read the Lower Manhattan map**

> Next, please calculate building density by parcel and keep every parcel in the results. First calculate how many buildings each parcel touches and put zero where there are none. Then clip buildings that cross parcel boundaries to each parcel. If you can summarize the area inside each parcel and the coverage percentage, include those too. Save what you actually calculated and describe the overall distribution.

> Once that Lower Manhattan map of buildings per parcel is ready, tell me in a few sentences what it shows, how to read the light and dark colors, and where the image is saved. Just use the map that's already been made.

![Lower Manhattan building-contact counts by parcel and the live Chinese readback](../assets/showcase/parcel-map.png)

**Check for clustering, then estimate rainfall and check the error**

> First enable the feature that calculates Moran's I. The registered name of the neighbor polygons is ghcn-voronoi, and the layer is ghcn_moran_voronoi. Please use the station_id and precipitation_mm columns, define neighbors by a shared edge, standardize the weights by row, and run 999 permutations. Save the result separately.

> Please make an inverse distance weighted precipitation map from the projected station layer ghcn_interpolation_sites. Use precipitation_mm, in millimetres. Use a two-kilometre grid, with bounds of 530,000 west, 4,470,000 south, 640,000 east and 4,560,000 north. Set the distance weighting power to two. Use three folds of spatial blocks for cross-validation, with ten-kilometre blocks and seed 20240124. Save the map and the errors.

**Ask about a picked record.** The screenshot shows the reply after the operator attached a fresh selection. The actual follow-up request is in [step ⑤](#recover-from-common-errors).

![The Sichuan settlements layer is selected in the map and table beside the reply for the attached record](../assets/manual/map-feature-selection.png)

<a id="use-the-workbench-and-check-results"></a>

## ④ How to read cards, review approvals, and verify outputs

**Check the cartography and vector cards.** Review the named layer, feature count, CRS and output path. Open the written layer in a separate GIS reader. Check feature positions against the originals and verify Chinese names, unmatched rows and zero-count features. In the Sichuan exercise, independent geometry checks found 13 settlements within the kilometre strip. For the sub-basin join, the 312 named records kept their original geometry and names, with zero unmatched.

**Read the parcel map by its legend.** The verified map covers 799 parcels. Sixteen touch no building, and the maximum is 11 buildings. Darker colors encode the count of buildings intersecting a parcel, including a building that intersects more than one parcel. To check the separate area calculation, inspect clipped building footprints inside each parcel and the denominator used for the percentage.

**Check selections and approvals.** Click the map feature or its row in the attribute table, use **Attach selection**, and confirm the label in the draft. If a workflow asks for approval, check the steps, inputs and parameters, pinned assets, and resource budget. Allow the specific run you reviewed, or reject it if any item is wrong. [Four-digest approval](operations.md#use-the-workbench-and-review-approvals)

**Read error and coverage together.** The independently read precipitation run returned a global Moran's I of about 0.318 with a permutation p-value of 0.001 under shared-edge adjacency. In the separate inverse distance weighting run, the root mean square error was about 0.557 mm for 31 of 42 holdout stations. Eleven stations had no prediction. Keep those eleven in the coverage denominator.

**Compare comparable runs.** In **Workflow → Compare runs**, choose completed runs from this session, select a baseline, and generate the comparison. Review the data, split, units and metric definitions before accepting a difference. Download the CSV after the comparison reflects the current runs. [Workflow comparison and CSV](workflows.md)

<a id="recover-from-common-errors"></a>

## ⑤ How to recover in plain language

When the selected feature expires, remove the old attachment from the message, click the correct map feature or table row again, and attach the fresh selection. The V12 operator let the Dujiangyan selection expire, then attached Yingxiu. Flash identified the newly selected record as Yingxiu Town.

> I selected a record again. Please look only at the one I attached this time and tell me what it's called and what type it is. Leave out the points nearby.

If layers appear far apart or a distance looks implausible, pause the overlay. Verify the coordinate declaration and units with the data provider, use the verified original, and save a separate corrected copy. [Real terrain and CRS recovery](operations.md#recover-from-common-errors)

<a id="verify-deliverables-and-scientific-limits"></a>

## ⑥ Boundaries and advanced tips

**Use each result for its stated purpose.** A buffer identifies places within the chosen distance. Building contact counts and footprint coverage answer different questions. Use a limited, valid study subset if a large overlay exceeds the available budget, and check overlapping building footprints before totaling their area.

**Compare the same holdouts.** Global Moran's I measures overall spatial association for the chosen neighbors and field. Use the same stations, date, spatial folds, coverage denominator and metric definition to compare interpolation methods. Ordinary kriging was verified in a separate host trial with a pinned extension. Comparing the two methods still requires scoring them on the same folds.

**Recheck after a change.** A modified input or a new run revision can invalidate the approval or the displayed comparison. Review the changed input, approve again when prompted, and regenerate the comparison before downloading the CSV. [Approval recovery and resource limits](operations.md#recover-from-common-errors)
