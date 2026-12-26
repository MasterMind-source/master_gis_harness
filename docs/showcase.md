# Master GIS Harness Showcase

English | [中文](showcase.zh.md)

This gallery collects real `deepseek-flash` workbench sessions across western Sichuan and New York, organized along the five core capability pillars. The Chinese page quotes the original user prompts; the English page translates them.

Back to [Master GIS Harness](../README.md).

<a id="gis-manuals"></a>

## Overview and manual map

| Pillar | Live example | Manual |
| --- | --- | --- |
| 1. Spatial Agent loop & Creation Mode | [Sichuan station-summary extension lifecycle](#creation-mode-extension-loop) | [GIS Quick Start and Environment Setup](gis/operations.md) · [Creation Mode and Extension Management](gis/creation-mode.md) |
| 2. Spatial formats, operators & cartography | [Lower Manhattan parcel building counts](#domain-01), [Dujiangyan viewshed and spatial SQL](#sichuan-viewshed-and-sql), [New York 3D terrain preview](#domain-06) | [Domain Computation Recipes](gis/domain-recipes.md) · [Data Visualization, Interaction and Cartography](gis/visualization-studio.md) |
| 3. Node workflows, batching & delivery | [Four-basin dual-threshold batch comparison](#batch-comparison-showcase) | [Computation Workflows, Batching and Reproducible Delivery](gis/workflows.md) |
| 4. GeoAI modeling & offline evaluation | [Minjiang bridge detection and water-change evaluation](#domain-05) | [GeoAI Spatial Modeling and Offline Evaluation](gis/geoai.md) |
| 5. QGIS Studio & open-source ecosystem | [Minjiang atlas visual review and GeoPDF export](#domain-02) | [QGIS Mode B cartography](gis/visualization-studio.md#qgis-mode-b-cartography) |

<a id="workbench-examples"></a>

## Live workbench examples

In every session, Flash plans work, requests tool actions, and explains checked outputs. For a DAG run, the user reviews four digests covering the graph, parameters, pinned assets, and budget, along with the execution lease generation. A single-use extension approval binds the principal, session, turn, call, action, snapshot, candidate, and signing key fingerprint. The host executes approved jobs in the configured sandbox and independently verifies the deliverables. Captions mark animations that pair an earlier verified output with a fresh reply.

### 1. Spatial Agent Loop & Creation Mode

**Long-session context recovery.** In a separate session covering 843 stations and 64 sub-basins, two automatic compactions and one manual compaction applied deterministic redaction. Subsequent requests recovered the current GIS state through re-projection.

<a id="creation-mode-extension-loop"></a>

#### Local GIS extension: author, cross-session execution, and revocation

> Find the local GIS extension that was just installed in the workbench and run it on the Sichuan stations table `data/sichuan-stations.csv` in the workspace. Save the summary JSON produced by the extension to a new output directory, and report the total count, counts by station kind, and the output file location.

In Session 1 on an authorized developer instance, Flash authored a Python station-summary operator, passed the host’s offline trial on the first attempt, and mounted the locally Ed25519-signed snapshot after single-use approval. In Session 2 on the same instance, Flash discovered and ran it on `data/sichuan-stations.csv` without injected extension catalog or snapshot hints. Independent OGR readback verified the counts across all 843 stations. After a second bound approval revoked the snapshot under the active-selection lock, the retry returned `EXTENSION_REVOKED` and wrote no new outputs.

![Local extension publication, lock-scoped revocation, and post-revoke refusal across two live sessions](assets/showcase/extension-creation-loop.webp)

In the workbench, open **Content center** from the right sidebar or the session header to view an extension’s status and draft a lifecycle action. Content center writes the selected snapshot ID into the chat draft as `expectedSnapshotId`. Review the draft in chat and send it to request approval. [Extension action drafts](gis/creation-mode.md#lifecycle-and-revocation)

### 2. Spatial Data Formats, Core Operators & Cartography

<a id="domain-01"></a>

<a id="domain-04"></a>

#### Lower Manhattan parcel building counts

> Now that the Lower Manhattan map of building counts by parcel is ready, please tell me in a few sentences what it shows, how to read the light and dark colors, and where the image is saved. Just use the map that's already been made.

The analysis counted building footprints intersecting each parcel while retaining parcels with zero intersections. Flash explained the published map in a fresh conversation alongside the verified image. The legend shows counts; use the separate clipped-area output for coverage percentages.

![Lower Manhattan parcel map with a building-count legend beside the Flash reply](assets/showcase/parcel-map.png)

<a id="sichuan-viewshed-and-sql"></a>

#### Dujiangyan viewshed and spatial SQL

> Use `data/dem-utm48n.tif` to create a viewshed map near Dujiangyan. Place the observer at easting 367,700 m, northing 3,430,040 m, 2 m above ground, with a 5,000 m maximum distance. Save the result as `sichuan-viewshed.tif` and report the visible, non-visible, and NoData pixel counts.

The terrain integrated pack produced a 335 × 335 `EPSG:32648` GeoTIFF with 6,779 visible cells, 105,446 cells with value 0, and 0 NoData cells, matching independent GDAL readback pixel for pixel. The zero count includes cells outside the 5 km radius. To count occluded cells within the radius, apply a separate distance mask before counting zeros. The straight-line model omits curvature and refraction corrections. In a separate vector-data session with a session-scoped catalog allowlist, spatial SQL returned 37 stations and 6 sub-basins, verified independently with OGR and SQLite.

![Dujiangyan 5,000 m viewshed counts and CRS summary beside the Flash reply](assets/manual/sichuan-viewshed.png)

![Session-scoped spatial SQL queries over Sichuan stations and sub-basins](assets/manual/sichuan-spatial-sql.png)

<a id="domain-06"></a>

<a id="domain-07"></a>

<a id="domain-09"></a>

#### New York 3D terrain mesh preview

> Please turn the New York 3D terrain mesh we just made into a preview I can rotate and zoom in a browser. When it's ready, tell me in two or three sentences where it's saved and how to view it.

The live session opened a WebGL2 mesh preview whose receipt independently verified 23,562 triangles. Clicking the surface reads local metre coordinates on the gridded mesh and can attach the point to chat while current; surface hits carry no raw laser-return identity.

![WebGL2 terrain preview and Flash instructions for opening it](assets/manual/terrain-viewer.png)

### 3. Node Workflows, Batch Processing & Reproducible Delivery

<a id="batch-comparison-showcase"></a>

#### Four-basin dual-threshold batch comparison

> Please review the comparison for the four western Sichuan watersheds at 900 m and 1,500 m. Which numbers changed? Also confirm what the engineering package and the delivery package with source and processing information are, and tell me where the files are.

The operator staged two batch drafts and exported the engineering ZIP and RO-Crate 1.1 archive from the verified runs. Flash requested baseline approval and read back the comparison and delivery archives: across the same four watersheds and quality filter, mean retained cells fell from 115,109.25 at 900 m to 91,062.50 at 1,500 m. The animation pairs fresh Flash dialogue with views of the completed runs, comparison table, and both archives.

![Flash reply beside the completed batch runs, comparison table and two delivery archives](assets/showcase/batch-run-comparison.webp)

**Workflow receipt inspection.** A separate execution across two workflows and six nodes tracked `executionSeq=2` from `published` to `completed`. The node evidence included verified receipts and native facts.

### 4. GeoAI Modeling, Training & Evaluation

<a id="domain-05"></a>

<a id="domain-10"></a>

#### Minjiang bridge detection and water-change evaluation

> I'm surveying bridges along the Minjiang River in Sichuan. I have Sentinel-2 images at ten-metre resolution and 23 bridge boxes marked on an open map. First enable the workbench's on-demand vision planning feature and use it to draft a training plan and data preparation script for single-class detection. Just plan it, with no trial runs, file conversion or separate programs. I want training, validation and the final blind test to cover different areas at least 800 metres apart. Briefly explain the model, how you'd tile the images and how we'd check the results.

Flash drafted the experiment. The host operator froze the spatial split, ran an approved YOLO11 trainer on a leased GPU, and scored the separate holdout on CPU. The monitor shows the 80-epoch history; at the predeclared confidence threshold, the holdout missed both bridges.

![YOLO11 training and validation over 80 epochs beside the Flash planning conversation](assets/manual/object-detection-training.png)

> I have Sentinel-2 images from two dates for the Minjiang corridor in Sichuan and a water-change reference made from Landsat. I want to find where the water surface changed. Could you use the workbench's on-demand vision experiment feature to draft a two-date change-detection experiment and a data preparation script? I plan to train in the west, validate in the centre and save the whole east for a blind test. Explain how to align the images and cut them into 256-pixel squares, how to stay within graphics memory limits and which metrics to check when water changes are rare. Give me the plan first and hold off on training.

The host ran the approved 40-epoch trainer and scored the frozen eastern holdout offline with ONNX on CPU without pickle. Flash interpreted the measured metrics: the model predicted every valid pixel as stable and missed all eight labeled changes (0 F1 and IoU on the change class).

![Change-detection plan, 40-epoch training monitor and Flash discussion of the missed changes](assets/showcase/change-detection-training.webp)

**CPU training metrics.** After a separate CPU training run finished, session-scoped RPC queries returned loss values for two epochs and exposed no host paths in the responses.

### 5. QGIS Studio & Open-Source Geospatial Ecosystem

<a id="domain-02"></a>

<a id="domain-03"></a>

<a id="domain-08"></a>

#### Minjiang watershed atlas visual review and GeoPDF export

> Please look at this new version and compare it with the first draft. Are the terrain, river and towns clearer? Then change the title to 四川岷江走廊地形与水系图, put the legend on its own at the right, and put 汶川、映秀、都江堰 in one line below the legend, clear of the main map. Keep the layout, layer order and resolution. Change only the text and placement and save a new image. Please answer briefly.

The user attached each rendered PNG draft for review. Flash identified layout and legibility issues and exported separate georeferenced GeoPDF pages for Wenchuan and Dujiangyan; the host assembled and checked the combined two-page file.

![Live Minjiang atlas review, terrain previews and georeferenced PDF results](assets/showcase/watershed-map-review.webp)

**Atlas sampling.** A separate five-page atlas used the `smart` QA policy. Read-back metrics covered pages 1, 3, and 5, giving 60% page coverage.

<a id="domain-11"></a>

## Runtime requirements and limits

Live dialogue uses the configured model provider while local spatial compute runs strictly inside host-admitted sandboxes and integrated packs. QGIS Mode B background Processing ran in the demonstrated environment; interactive Mode A desktop streaming requires QGIS, Xvfb, and HTML5-capable Xpra (absent on the test host), and dense photogrammetry requires configured reconstruction engines. See the [setup guide](gis/operations.md#choose-and-verify-packs) to verify your environment.

Linux x86_64 has passed end-to-end verification. Check the platform matrix for setups still marked `LIMITED`, and run Doctor on your instance before choosing a QGIS or GPU example. [Platform verification matrix](gis/operations.md#platform-maturity)

Read output receipts alongside files, CRS, units, and source coverage. GeoAI holdout scores describe the frozen test area and carry limited statistical evidence when positive labels are scarce.
