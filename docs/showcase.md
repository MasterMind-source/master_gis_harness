# Master GIS Harness showcase

English | [中文](showcase.zh.md)

These examples follow real `deepseek-flash` conversations through map review, spatial processing and delivery in western Sichuan and New York. The Chinese page quotes the original user requests. The English page translates them.

Back to [Master GIS Harness](../README.md).

<a id="gis-manuals"></a>

## Find a GIS manual

- [GIS quick start, onboarding and creation mode](gis/operations.md)
- [Urban vector analysis, spatial statistics and cross-run comparison](gis/vector-analytics.md)
- [Terrain, hydrology, thematic cartography and QGIS Studio](gis/qgis-studio.md)
- [Scientific data, batch aggregation and research reproducibility](gis/workflows.md)
- [Multi-source remote sensing and GeoAI modeling and evaluation](gis/geoai.md)
- [3D point clouds and geodetic surveying](gis/3d-survey.md)

<a id="workbench-examples"></a>

## Examples from the workbench

Flash uses the authorized data and previews to plan work, request tool actions and explain results. When a workflow asks for approval, the user reviews the four digests for the workflow graph, parameters, pinned assets and resource budget. Approval also binds the revision and execution lease generation. The host checks that approval, runs the permitted steps in the configured environment and checks deliverables before publication. Captions identify when a view shows an earlier result reopened beside a fresh reply.

<a id="domain-01"></a>

<a id="domain-04"></a>

### Read a parcel map in Lower Manhattan

> Now that the Lower Manhattan map of building counts by parcel is ready, please tell me in a few sentences what it shows, how to read the light and dark colors, and where the image is saved. Just use the map that's already been made.

The analysis counted building footprints that intersect each parcel and kept parcels with zero intersections. Flash explained the published map in a fresh conversation alongside the same verified image. The legend shows counts. Use the separate clipped-area output to read coverage percentages.

![Lower Manhattan parcel map with a building-count legend beside the Flash reply](assets/showcase/parcel-map.png)

<a id="domain-02"></a>

<a id="domain-03"></a>

<a id="domain-08"></a>

### Revise the Minjiang atlas from the rendered map

> Please look at this new version and compare it with the first draft. Are the terrain, river and towns clearer? Then change the title to 四川岷江走廊地形与水系图, put the legend on its own at the right, and put 汶川、映秀、都江堰 in one line below the legend, clear of the main map. Keep the layout, layer order and resolution. Change only the text and placement and save a new image. Please answer briefly.

The user attached each rendered version for review. Flash identified layout and legibility issues and exported separate georeferenced PDF pages for Wenchuan and Dujiangyan. The host assembled and checked the combined two-page file. The animation shows four views from the live session, including the terrain previews and exported pages.

![Live Minjiang atlas review, terrain previews and georeferenced PDF results](assets/showcase/watershed-map-review.webp)

### Compare two runs across four Sichuan watersheds

> Please review the comparison for the four western Sichuan watersheds at 900 m and 1,500 m. Which numbers changed? Also confirm what the engineering package and the delivery package with source and processing information are, and tell me where the files are.

The operator prepared the two batch drafts and exported the engineering and RO-Crate archives from the verified runs. Flash requested baseline approval and later read back the comparison and archives. With the same four watersheds and quality rule, the mean retained-cell count fell from 115,109.25 at 900 m to 91,062.50 at 1,500 m. The animation pairs fresh Flash dialogue with views of the reopened runs, comparison and archives.

![Flash reply beside the completed batch runs, comparison table and two delivery archives](assets/showcase/batch-run-comparison.webp)

<a id="domain-06"></a>

<a id="domain-07"></a>

<a id="domain-09"></a>

### Open a 3D terrain preview for New York

> Please turn the New York 3D terrain mesh we just made into a preview I can rotate and zoom in a browser. When it's ready, tell me in two or three sentences where it's saved and how to view it.

The live session opened a WebGL2 preview of the mesh. Its receipt independently verified 23,562 triangles. Click to inspect local metre coordinates on the gridded surface, then attach the point to chat while the selection is current. The coordinates describe an intersection with the mesh and carry no raw laser-return identity.

![WebGL2 terrain preview and Flash instructions for opening it](assets/manual/terrain-viewer.png)

<a id="domain-05"></a>

<a id="domain-10"></a>

### Plan GeoAI experiments and check the geographic holdout

> I'm surveying bridges along the Minjiang River in Sichuan. I have Sentinel-2 images at ten-metre resolution and 23 bridge boxes marked on an open map. First enable the workbench's on-demand vision planning feature and use it to draft a training plan and data preparation script for single-class detection. Just plan it, with no trial runs, file conversion or separate programs. I want training, validation and the final blind test to cover different areas at least 800 metres apart. Briefly explain the model, how you'd tile the images and how we'd check the results.

Flash drafted the experiment. The host operator froze the split, ran an approved YOLO11 trainer on a leased GPU and scored the separate holdout on CPU. The monitor shows the 80-epoch training and validation history. At the predeclared confidence threshold, the holdout missed both bridges.

![YOLO11 training and validation over 80 epochs beside the Flash planning conversation](assets/manual/object-detection-training.png)

> I have Sentinel-2 images from two dates for the Minjiang corridor in Sichuan and a water-change reference made from Landsat. I want to find where the water surface changed. Could you use the workbench's on-demand vision experiment feature to draft a two-date change-detection experiment and a data preparation script? I plan to train in the west, validate in the centre and save the whole east for a blind test. Explain how to align the images and cut them into 256-pixel squares, how to stay within graphics memory limits and which metrics to check when water changes are rare. Give me the plan first and hold off on training.

The host ran the approved 40-epoch trainer and scored the fixed eastern holdout offline with ONNX on CPU, without loading pickle. Flash interpreted the measured results. The model predicted every valid pixel as stable and missed all eight labeled changes. Change-class F1 and IoU were both zero. The final view reopens the original discussion.

![Change-detection plan, 40-epoch training monitor and Flash discussion of the missed changes](assets/showcase/change-detection-training.webp)

### Author, run across sessions, and revoke a local GIS extension

> Find the local GIS extension that was just installed in the workbench and run it on the Sichuan stations table `data/sichuan-stations.csv` in the workspace. Save the summary JSON produced by the extension to a new output directory, and report the total count, counts by station kind, and the output file location.

In Session 1 on an authorized developer instance, Flash authored a Python station-summary operator, passed the host's offline trial on the first attempt, and mounted the locally Ed25519-signed snapshot after single-use approval. In Session 2 on the same instance—with zero injected extension hints—Flash discovered the mounted snapshot, ran it on `data/sichuan-stations.csv`, and produced counts across all 843 stations that matched an independent OGR check. After a second bound approval revoked that snapshot under the active-selection lock, retrying execution returned `EXTENSION_REVOKED` with zero side effects.

![Local extension publication, lock-scoped revocation, and post-revoke refusal across two live sessions](assets/showcase/extension-creation-loop.webp)

### Run Sichuan viewshed and spatial SQL checks

> Use `data/dem-utm48n.tif` to create a viewshed map near Dujiangyan. Place the observer at easting 367,700 m, northing 3,430,040 m, 2 m above ground, with a 5,000 m maximum distance. Save the result as `sichuan-viewshed.tif` and report the visible, non-visible, and NoData pixel counts.

The terrain pack produced a 335 × 335 `EPSG:32648` GeoTIFF with 6,779 visible cells, 105,446 non-visible cells, and 0 NoData cells, matching an independent GDAL viewshed calculation pixel for pixel while noting straight-line curvature and refraction limits. In a separate vector-data session with a session-bound spatial catalog allowlist, native spatial SQL queries over Dujiangyan returned 37 stations and 6 sub-basins verified independently with OGR and SQLite.

![Dujiangyan 5,000 m viewshed counts and CRS summary beside the Flash reply](assets/manual/sichuan-viewshed.png)

![Session-scoped spatial SQL queries over Sichuan stations and sub-basins](assets/manual/sichuan-spatial-sql.png)

<a id="domain-11"></a>

## Runtime requirements and limits

Live dialogue uses the configured model provider. Local spatial jobs use the tools and runtimes admitted on the host. QGIS background Processing ran in the demonstrated environment. Interactive Mode A needs QGIS, Xvfb and HTML5-capable Xpra, which was unavailable on that host. Dense photogrammetry also lacked the required reconstruction engines. The [setup guide](gis/operations.md#choose-and-verify-packs) shows how to check your installation.

Read the output receipts alongside the files, CRS, units and source coverage. A receipt records the checks the workbench performed. GeoAI scores describe the frozen holdout, with particularly limited evidence where positive labels are scarce.
