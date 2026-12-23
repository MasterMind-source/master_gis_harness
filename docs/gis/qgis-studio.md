---
description: "Preview QGIS projects, derive terrain layers, refine a Chinese watershed map, and verify a georeferenced atlas."
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# Terrain, hydrology, thematic cartography and QGIS Studio

English | [中文](qgis-studio.zh.md)

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Open a QGIS project to see whether terrain, rivers and settlements line up. Make a hillshade or trace where water collects, then turn the layers into a readable Chinese map for a report. You can inspect the rendered map, ask for a clearer layout, and export separate map pages that retain their geographic positions.

**Contents**

- [What this guide helps you do](#what-problems-it-solves)
- [Which packs to install and what data to prepare](#prepare-data-and-activate-capabilities)
- [What to tell the assistant directly](#ask-the-ai-directly)
- [How to read cards, review approvals, and verify outputs](#use-the-workbench-and-check-results)
- [How to recover in plain language](#recover-from-common-errors)
- [Boundaries and advanced tips](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## ② Which packs to install and what data to prepare

Use a writable workspace and a trusted `.qgs` or `.qgz` project with readable local layers. Install a Chinese font such as Noto Sans CJK SC in the rendering runtime before rendering Chinese titles, legends or page names. [Workbench setup and pack selection](operations.md#choose-and-verify-packs)

| Task | Signed pack archive | Data and environment |
| --- | --- | --- |
| Minjiang terrain and watershed maps | `gis-pack-scenario-watershed-map.dspack`, which references `gis-pack-terrain-hydro.dspack` and `gis-pack-cartography-pro.dspack`. Add `gis-pack-qgis.dspack` for the QGIS backend. | Prepare clipped Copernicus GLO-30 elevation data for the Sichuan Minjiang corridor from Dujiangyan through Yingxiu to Wenchuan in `EPSG:32648`. Use a north-up, metre-based grid with square pixels, a declared NoData value, and documented EGM2008 elevations. Prepare the aligned OpenStreetMap main river and towns, sub-basin boundaries, a lighter terrain raster for layout, and two named atlas coverage features. |
| Lower Manhattan parcel processing | `gis-pack-qgis.dspack` for Processing. Use `gis-pack-scenario-parcel-map.dspack` when you also want to make the parcel map. | Prepare the NYC Open Data parcel GeoPackage in `EPSG:26918`. The parcel-count map also uses building footprints from the same study area. |
| Reviewed custom QGIS work | `gis-pack-qgis.dspack` and the separately authorized `gis-pack-geoai-dev.dspack` | Use the prepared Minjiang sub-basin layer and the exact reviewed and signed QGIS Processing script and model. The extension trial needs the configured isolated worker. |

For background Processing, have the administrator configure a working PyQGIS/GDAL runtime and verify the approved `qgis_process` executable and recipe catalog. Use the recipe from the configured catalog so its digest matches the approved recipe. [Processing setup](../../packages/gis/ext-qgis-processing/README.md#interaction-details) · [Atlas inputs](../../packages/gis/map-atlas/README.md#usage)

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

The requests below are English translations of real V12 `deepseek-flash` turns. The Chinese guide gives the original wording. Open the prepared data before you send them.

**Make basic terrain layers and draft the atlas layout**

> Please use the clipped elevation map already in the workspace to make slope, aspect, and hillshade maps of the Minjiang valley. Save each as a file I can open. Just make those three maps in this step, with no installation, workflow setup or packaging. Keep the original map.

> Open the Minjiang project in the background preview and read the current layers. Then find and enable the multi-layer print layout and atlas features, and use the layout to draw a first landscape draft of the Minjiang corridor in Chinese. Use the full extent of the lightweight elevation map as the base, with the sub-basins, the Minjiang main stem and three towns over it. The vector layer names match the filenames. Title it 岷江走廊 and add a legend and a scale bar. Save an actual preview image. There's no need to read the instructions file or try other styles.

![Four views from the live watershed session show the preview, terrain layers, and georeferenced outputs](../assets/showcase/watershed-map-review.webp)

![Third visual review beside the revised Minjiang map and links to the two GeoPDF pages](../assets/manual/watershed-map-review.png)

**Run background processing on New York parcels**

> I want to see how the New York parcels are distributed. Please enable just the desktop mapping software's background processing, calculate a centroid for each parcel in the dataset, and save them as a separate point layer. Please actually run it and tell me where the result is.

The following map is from the separate parcel-count analysis. Its colors show how many buildings intersect each parcel. The centroid exercise produces a point layer. [Parcel map inputs and readback](vector-analytics.md#use-the-workbench-and-check-results)

![The verified Lower Manhattan parcel-count map and the Flash reply interpreting it](../assets/showcase/parcel-map.png)

**Run a reviewed script and model on the Minjiang sub-basins**

> Please use the two custom extensions we just approved to produce two outputs for the Minjiang sub-basins. First use the script to create risk buffers based on 100 metres, then use the model to find the center point of each sub-basin. Use the original sub-basin layer for both. Save them separately and tell me briefly how many features each contains and what kinds of geometries they are.

![The reviewed QGIS script and model produced 64 sub-basin buffer polygons and 64 center points](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

## ④ How to read cards, review approvals, and verify outputs

**Check the preview and Processing cards.** Confirm the project, layer name, geometry type, CRS, units and output path. Select a feature on the map or its matching row in the table and attach the selection before asking about it. Open the saved layers in an independent GIS reader. The New York background run returned 799 centroids and, on a separate request, 799 convex hulls. The reviewed script and model returned 64 valid polygon features and 64 point features in separate GeoPackages.

**Review approvals before executing a workflow.** Check the four digests for the workflow steps, inputs and parameters, pinned assets, and resource budget. Allow the reviewed run or reject it if the snapshot or scope differs from what you intend. Keep the reviewed script and model versions pinned. [Approval controls](operations.md#use-the-workbench-and-review-approvals)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

**Review the rendered image, then read back the files.** Open the saved PNG and attach it for the next visual quality check. Check whether the legend covers the river, whether the town names are legible, and whether the title uses the intended Chinese glyphs. After export, open each PDF page independently and check the Chinese page name, main and index maps, coordinate reference and map extent.

The Minjiang run included three image-backed review turns and two separately verified georeferenced pages, Wenchuan and Dujiangyan. Flash exported the two pages. The host assembled and verified the combined two-page GeoPDF. Use the individual files when you need the model-exported, independently verified output.

<a id="recover-from-common-errors"></a>

## ⑤ How to recover in plain language

The first Minjiang draft had opaque sub-basin fills over the terrain. The operator kept each rendered version, attached it to the next message, and asked for a specific layout change.

> Please look at this actual first draft. In two sentences, tell me specifically what you can see in the map and the legend, and what's wrong. Then keep the print layout and resolution that worked and redraw it with the towns, Minjiang main stem and elevation from top to bottom. Hide the sub-basin fill for now so it doesn't cover the terrain. Save a separate revised image for me. No need to try other approaches.

> Please look at this new version and compare it with the first draft. Are the terrain, river and towns clearer? Then change the title to 四川岷江走廊地形与水系图, put the legend on its own at the right, and put 汶川、映秀、都江堰 in one line below the legend, clear of the main map. Keep the layout, layer order and resolution. Change only the text and placement and save a new image. Please answer briefly.

> Please look at this final version and check exactly where the new title, legend and place names sit. Look for any overlap or missing characters. Then enlarge the page names and use the two existing atlas areas to export a georeferenced Chinese atlas, one page for Wenchuan and one for Dujiangyan. Use the Chinese names from the atlas areas and keep the main map and index map. Set the index extent to 325,000–425,000 metres east and 3,370,000–3,530,000 metres north, with plenty of room around the main map. Keep the towns, main river and elevation layers. Export only georeferenced PDFs, keep the individual pages and, if possible, combine them in one two-page georeferenced document. Please actually export the pages and reply briefly.

If a reviewed extension's permission changes, check its status. The test verified that deactivation blocked execution and that retries after revocation produced no new files. Use an active, reviewed snapshot for new work. [Extension review](operations.md#approve-and-activate-extensions)

> The permissions for those two extensions just changed. Please try the original script and model again on the same sub-basins and save new results separately. If the system refuses, tell me in Chinese what status it reports for each extension and why. There's no need to use another method to fill in the results.

<a id="verify-deliverables-and-scientific-limits"></a>

## ⑥ Boundaries and advanced tips

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

**Background preview and interactive desktop.** Mode B offers headless QGIS preview. Mode A streaming needs host QGIS, Xvfb, Xpra with HTML5 assets and a compatible viewer. The test host lacked `xpra`, so the desktop did not launch. Save or discard pending edits before an authorized desktop handover, and commit the reviewed project before relying on it in Mode B. [Desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover)

**GDAL raster processing.** GDAL-backed recipes such as clipping a raster by extent require `qgis_process` plus `gdal_translate` and any companion GDAL command-line tools the recipe invokes on the host. If a required utility is missing, QGIS Processing reports a backend failure and the recipe produces no verified output. On the test host, the extent clip failed because `gdal_translate` was missing.

The live request that checked the desktop was:

> I'd also like to open this desktop mapping software in my browser to edit the map. Please check whether this machine can actually provide an interactive desktop window. If a component is missing, tell me what I can still use.

**Terrain and flooding.** Check the elevation units, vertical datum, outlet and raster edge before interpreting a watershed. In the Minjiang example, independent readback verified 14,390 wet cells under a 735 m water-level assumption and showed that the wet extent reached the DEM edge. Treat it as a terrain-based screening result within the grid. [Terrain and hydrology data preparation](#prepare-data-and-activate-capabilities)
