---
description: "Preview QGIS projects, derive terrain layers, refine a Chinese watershed map, and verify a georeferenced atlas."
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# Terrain, hydrology, thematic cartography and QGIS Studio

English | [中文](qgis-studio.zh.md)

<a id="what-problems-it-solves"></a>

Open a QGIS project to check alignment, derive terrain and drainage layers, and export a Chinese-language atlas with independently readable, georeferenced pages.

**Contents**

- [Prerequisites and packs](#prepare-data-and-activate-capabilities)
- [Terrain derivatives and watershed analysis](#ask-the-ai-directly)
- [Map layouts and atlas export](#produce-and-check-maps)
- [Background Processing and custom scripts](#run-qgis-processing-recipes)
- [Output verification](#use-the-workbench-and-check-results)
- [Troubleshooting](#recover-from-common-errors)
- [Known limitations](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and packs

Use a writable workspace and a trusted `.qgs` or `.qgz` project whose local layers are readable. Install a font with the required Chinese glyphs, such as Noto Sans CJK SC, in the rendering runtime. [Workbench setup and pack selection](operations.md#choose-and-verify-packs)

| Task | Signed pack archive | Data and environment |
| --- | --- | --- |
| Minjiang terrain, hydrology, and watershed maps | `gis-pack-scenario-watershed-map.dspack`, which references `gis-pack-terrain-hydro.dspack` and `gis-pack-cartography-pro.dspack`. Add `gis-pack-qgis.dspack` for the QGIS backend. | Clip Copernicus GLO-30 elevation data to the Sichuan Minjiang corridor from Dujiangyan through Yingxiu to Wenchuan in `EPSG:32648`. Use a north-up grid with square pixels in metres, a declared NoData value, and documented EGM2008 elevations. Prepare the aligned OpenStreetMap main stem and towns, sub-basin boundaries, a lightweight terrain raster for the layout, and two named atlas coverage features. |
| Lower Manhattan parcel processing | `gis-pack-qgis.dspack` for Processing. Add `gis-pack-scenario-parcel-map.dspack` to produce the parcel map. | Prepare the NYC Open Data parcel GeoPackage in `EPSG:26918`. The parcel-count map also uses building footprints from the same study area. |
| Reviewed custom QGIS work | `gis-pack-qgis.dspack` and the separately authorized `gis-pack-geoai-dev.dspack` | Use the prepared Minjiang sub-basin layer and the exact reviewed and signed QGIS Processing script and model. Configure an isolated worker for extension trials. |

<a id="ask-the-ai-directly"></a>

## Terrain derivatives and watershed analysis

1. Open the Minjiang project and check that the clipped digital elevation model (DEM), main river, and settlements align. Check the DEM units, vertical datum, NoData mask, outlet location, and grid extent before interpreting drainage.
2. Derive slope, aspect, and hillshade from the clipped DEM. Save each as a separate raster and retain the original.
3. For watershed analysis, route flow on the projected DEM and identify the basins. Check the basin and outlet positions against the river and terrain before using them in a map. [Hydrology recipes and input limits](../../packages/gis/ext-qgis-processing/README.md#interaction-details)

> Use the clipped Minjiang DEM to calculate slope, aspect, and hillshade. Save each result separately.

**Expected result.** The three derivative rasters open independently and align with the source DEM. In the separate 735 m water-level example, the screening result contains 14,390 wet cells and reaches the DEM edge. [Interpretation limits](#verify-deliverables-and-scientific-limits)

### Compute a terrain viewshed

1. Prepare a projected DEM in metres with a declared CRS and NoData value, and install `gis-pack-terrain-hydro.dspack`.
2. Specify the observer coordinates in the DEM's CRS, observer height above ground, and an explicit maximum analysis distance (`max_distance_m`).
3. Reopen the resulting GeoTIFF in GDAL or QGIS to check dimensions, CRS, and visible vs. non-visible cell counts.

> Use `data/dem-utm48n.tif` to create a viewshed map near Dujiangyan at easting 367,700 m, northing 3,430,040 m, observer height 2 m, maximum distance 5,000 m. Save as `sichuan-viewshed.tif` and report the pixel counts.

**Expected result.** The 5,000 m Dujiangyan viewshed produces a 335 × 335 `EPSG:32648` raster with 6,779 visible cells, 105,446 non-visible cells, and 0 NoData cells, matching independent GDAL viewshed readback pixel for pixel. The fixed GDAL backend runs a straight-line model without Earth curvature or refraction correction.

![Dujiangyan 5,000 m viewshed pixel counts and model notes](../assets/manual/sichuan-viewshed.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

## Map layouts and atlas export

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

### Preview the project and render a draft

1. Open the Minjiang project in Mode B and list its layers. Enable the multi-layer print layout and atlas features. Use the full extent of the lightweight elevation raster as the landscape map extent. Use the filenames to identify the vector layers.
2. Put the sub-basins, Minjiang main stem, and three towns over the elevation raster. Set the Chinese title to 岷江走廊 and add a legend and scale bar.
3. Save a rendered PNG and open it before requesting changes.

> Render a landscape map titled 岷江走廊 using the prepared terrain, sub-basins, river, and towns. Save a PNG with a legend and scale bar.

**Expected result.** The saved draft shows the full terrain extent and the requested layers and map elements.

![Minjiang project preview, terrain layers, and georeferenced map outputs](../assets/showcase/watershed-map-review.webp)

### Review the PNG and export the atlas

1. Attach the first PNG and inspect the map and legend. If the sub-basin fill obscures the terrain, hide the fill and order the visible layers from top to bottom as towns, main stem, and elevation. Keep the layout and resolution, and save a revised PNG.
2. Attach the revision and compare terrain, river, and town visibility with the first draft. Change the title to 四川岷江走廊地形与水系图, put the legend in a separate area on the right, and place 汶川、映秀、都江堰 on one line below it, clear of the main map. Keep the layout, layer order, and resolution. Save a new PNG.
3. Attach the final PNG. Check the positions of the title, legend, and town names for overlaps and missing glyphs. Enlarge the page names. Use the two prepared coverage features and their Chinese labels for the 汶川 and 都江堰 pages. Retain the main and index maps and the towns, river, and elevation layers. Set the index extent to eastings 325,000–425,000 m and northings 3,370,000–3,530,000 m so it contains both main-map extents.
4. Export as GeoPDF and retain both page files. Open each page independently and verify the Chinese page name, main and index maps, CRS, and extent. [Atlas inputs and export](../../packages/gis/map-atlas/README.md#usage)

> Check the attached revision for overlapping labels or missing Chinese characters. Export one GeoPDF per atlas area using the configured index extent.

**Expected result.** The three image reviews cover the draft, revision, and final map. The export produces separate georeferenced atlas pages for Wenchuan and Dujiangyan.

![Revised Minjiang map and links to the two GeoPDF pages](../assets/manual/watershed-map-review.png)

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## Background Processing and custom scripts

### Run a catalog recipe

1. Have the administrator configure PyQGIS/GDAL and verify the approved `qgis_process` executable and recipe catalog. Select the recipe from that catalog so its digest matches the approval. [Processing setup](../../packages/gis/ext-qgis-processing/README.md#interaction-details)
2. Enable QGIS background Processing. Select the prepared parcel layer and a new output path. Run the centroid recipe. For parcel hulls, run the convex hull recipe separately with its own output path.

> Run QGIS centroids on the New York parcel layer and save the points to a separate GeoPackage. Report the output path.

**Expected result.** With the prepared parcels, the centroid output contains 799 points and the separate convex hull output contains 799 features.

The map below shows the building-intersection count for each parcel. Use the Processing output to check the centroid point layer. [Parcel map verification](vector-analytics.md#use-the-workbench-and-check-results)

![Lower Manhattan map shaded by parcel building count](../assets/showcase/parcel-map.png)

### Run a reviewed script and model

1. Pin the approved, active versions of the signed script and model in the configured offline OCI environment. Before allowing a workflow, review the four digests for steps, inputs and parameters, pinned assets, and resource budget. Reject the run if the snapshot or scope differs from what you intend. [Workflow approval](operations.md#use-the-workbench-and-review-approvals)
2. Run the buffer script with a distance of 100 m and the center-point model as separate operations. Use the original sub-basin layer for both and assign a separate new GeoPackage to each.
3. Reopen the two GeoPackages and check geometry type, validity, and feature count.

> Run the approved 100 m buffer script and center-point model on the original Minjiang sub-basins. Save the two outputs separately and report their feature counts.

**Expected result.** The script returns 64 valid buffer polygons. The model returns 64 points.

![Approved QGIS script and model outputs for the Minjiang sub-basins](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

## Output verification

1. Check the preview and Processing cards for the project, layer name, geometry type, CRS, units, and output path. Select a feature on the map or its row in the table and attach the selection before asking about it.
2. Open the saved rasters, vectors, and GeoPDF pages in an independent GIS reader. Compare their metadata and extents with the source data and reviewed settings. Use the individual atlas pages when you require the assistant-exported, independently verified files.
3. If a combined two-page GeoPDF is required, have the host operator assemble it from the individual pages and verify both pages in the resulting file.

**Expected result.** The GIS reader opens the saved outputs with the expected geometry, CRS, and extent, and both GeoPDF pages retain their georeferencing.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Terrain is hidden in the draft | The sub-basin fill is opaque. | Hide the fill, keep the towns and river above the DEM, and render a new PNG for review. |
| Chinese labels are missing glyphs or obscure the main map | The rendering font lacks the required glyphs, or labels and map items overlap. | Install a font with the required glyphs in the rendering runtime, adjust the layout, and inspect a new PNG. |
| Extent clip fails / `BACKEND_ERROR` | A GDAL-backed clip (`gdal:cliprasterbyextent`) requires `qgis_process` and an optional `gdal_translate` executable visible on the native worker's `/usr/bin:/bin` PATH (not only the interactive host shell PATH). A missing utility leaves no verified output. | Run `gis-doctor` or the Launcher environment check to compare host vs. worker PATH, and install the missing command before retrying. |
| `EXTENSION_NOT_ACTIVE` | The selected extension is disabled and execution is blocked. | Check the selected snapshot's status and reason. Run an active, reviewed snapshot. [Extension review](operations.md#approve-and-activate-extensions) |
| `EXTENSION_REVOKED` | The signed snapshot has been revoked. Retries produce no new files. | Confirm the revocation, stop using that snapshot, and review an eligible replacement before running again. |
| Desktop fails to launch / `MODE_A_FAILED` | A host helper such as `xpra` may be missing, or layer paths may be incompatible with desktop streaming. | Abort the failed handover. Check [desktop prerequisites](#stream-the-optional-mode-a-desktop) and layer paths before retrying. Continue previewing in Mode B while the desktop is unavailable. |

<a id="verify-deliverables-and-scientific-limits"></a>

## Known limitations

- **Flood screening.** The 735 m example is a terrain-based screening result within the input grid. An extent that reaches the DEM edge leaves conditions outside the grid unresolved.
- **Atlas assembly.** The atlas export produces the independently georeferenced page files. The combined two-page GeoPDF in the example is assembled and verified on the host.

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

### Optional Mode A desktop streaming

Mode B provides a headless QGIS preview. Mode A requires host QGIS, Xvfb, Xpra with HTML5 assets, and a compatible viewer. Check that the host can provide an interactive desktop before requesting an authorized handover. Save or discard pending edits before handover, and commit the reviewed desktop project before using those edits in Mode B. [Desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover)
