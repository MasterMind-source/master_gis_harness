---
description: "Derive terrain and drainage from a DEM, edit a QGIS project, check a Chinese thematic map, and export a georeferenced atlas."
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# Terrain, hydrology, thematic cartography and QGIS Studio

English | [中文](qgis-studio.zh.md)

<a id="what-problems-it-solves"></a>

## What problems it solves

Turn a digital elevation model (DEM) into slope, aspect and hillshade rasters. Use the signed QGIS Processing catalog for drainage analysis, from filling depressions and routing D8 flow to delineating basins and extracting streams.

Open a project in PyQGIS Mode B to preview style changes and select features in the attribute table or on the map. Produce a Chinese thematic map with vector overlays, titles and legends, then run one to three visual quality checks in a single export. The checks include overlap between labels placed by QGIS's PAL engine. Export a coverage-driven atlas with one georeferenced PDF per page.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#prepare-data-and-activate-capabilities)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and check results](#use-the-workbench-and-check-results)
- [Verify deliverables and scientific limits](#verify-deliverables-and-scientific-limits)
- [Recover from common errors](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## Prepare data and activate capabilities

Work in an approved, writable workspace. Stage files in visible folders such as `data/` and `projects/` and use workspace-relative paths. Create the parent directory for new outputs. Open only trusted projects, layer sources and style documents. [Workbench setup](operations.md)

| Input | Preparation |
| --- | --- |
| Elevation | Use a self-contained single-band GeoTIFF on an unrotated, north-up grid with square pixels, a local projected EPSG CRS in metres and elevations stored in metres. Confirm the NoData mask and record the actual vertical reference, such as EGM2008 orthometric heights or WGS 84 ellipsoidal heights. For Processing to copy that declaration into its filled DEM, store it as `VERTICAL_DATUM` in the source. |
| Studio and atlas | Stage a trusted `.qgz` or `.qgs` with accessible local layers. For an atlas, prepare a vector coverage layer with a feature per page and an index extent that contains every main map extent. Commit edits, checkpoint and close any GeoPackage before export. [Atlas inputs](../../packages/gis/map-atlas/README.md#usage) |
| Chinese map text | Use UTF-8 titles, legend labels and page names. Install a font covering the required CJK glyphs, such as Noto Sans CJK SC, in the rendering runtime. For the fixed raster map with a vector overlay, put the layer in the DEM's projected CRS. [Map inputs and fonts](../../packages/gis/map-production/README.md#use-this-package) |

Use the `gis-terrain-hydro` profile for native terrain and hydrology. Use `gis-pack-qgis` to enable the Processing provider `ext-qgis-processing` (entry `gis-ext-qgis-processing`). Use `gis-pack-cartography-pro` for map production. For the unified tool `map.produce_cartography`, set `cartography: true` in the `gis-map-production` configuration. [Pack activation](operations.md#activate-domain-tools)

Before starting the desktop Launcher or Host, set `GIS_QGIS_PROCESSING_SHA256` to the SHA-256 of the approved `qgis_process` executable in the worker runtime. Use exactly 64 lowercase hexadecimal characters.

For each call to `gis_ext_qgis_processing.run`, choose the digest that matches the recipe from the two listed under `assetSnapshotDigest` in the tool's parameter description. Using the other catalog's digest fails with `ASSET_SNAPSHOT_DRIFT`. [Processing recipe inputs and receipts](../../packages/gis/ext-qgis-processing/README.md#interaction-details)

| Recipe catalog | Digest for `assetSnapshotDigest` | Examples |
| --- | --- | --- |
| 9 built-in recipes | Built-in catalog digest (`builtinAssetSnapshotDigest`) | Slope (`gdal:slope`) |
| 36 signed distributed recipes in `lib/qgis/recipes/` | Signed distributed catalog digest (`extendedAssetSnapshotDigest`) | Aspect (`gdal:aspect`), hillshade (`gdal:hillshade`) and watershed delineation (`hydro:watershed_bundle`) |

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

Mode B is the default headless PyQGIS preview and uses a private QGIS profile without an OS sandbox. Optional Mode A requires host QGIS, Xvfb and Xpra with HTML5 assets, often packaged as `xpra` and `xpra-html5`, plus a viewer supplied by the embedding app. Save or discard pending Mode B edits before handing off a `.qgz`. Mode A holds the writer lock and edits a private copy. Commit checks the original digest, publishes the project and reloads Mode B. Layer data edits on the copy are discarded. [Desktop handover and streaming](../../packages/gis/qgis-studio/README.md#desktop-handover)

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Copy a prompt into chat. Replace the sample paths, layer names, CRS and vertical datum with values verified for your study area. Studio can open an approved project through `gis.qgis.handover` when the host has enabled tool access to that workspace.

### Derive terrain and delineate watersheds

> Check that `data/dem.tif` is north-up with square pixels and metre elevations, and confirm its declared EGM2008 vertical datum before continuing. Use QGIS Processing to produce slope in degrees, downslope aspect and hillshade. Delineate watersheds with D8 and return the filled DEM, direction, accumulation, basins, streams and optional outlet points in a new `drainage` directory. Report the stream threshold in cells and flag basins that touch the DEM or NoData boundary.

### Open and style a project

> Open `projects/terrain.qgz` in QGIS Studio Mode B. Change the elevation layer's color ramp to Viridis and show me the preview. Select a stream feature and show its matching attribute row and map highlight. Let me review the edits before saving. I'll attach the map pick if I want to ask about that feature.

### Check a Chinese thematic map

> Make a Chinese thematic map from `data/dem.tif` and `drainage/streams.gpkg` using its `streams` vector layer. Use the title “地形与汇流网络” and Chinese legend labels. Run up to three visual quality checks in the same export. Report the last attempted round, selected round and stop reason, and show the selected PNG with blank area, contrast, edge clipping and label overlap.

### Export a georeferenced atlas

> Use `data/coverage.gpkg` as the atlas coverage source and make one GeoPDF per selected feature in its `districts` layer. Use its verified projected CRS, sort by `district_id`, show the Chinese district names, and include an index map. Export to a new `runs/terrain-atlas` directory. Check that every PDF reopens with georeferencing and report the page list and file hashes.

<a id="use-the-workbench-and-check-results"></a>

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

## Use the workbench and check results

Start with the QGIS project preview for interactive edits. Use the export's tool card to check the rendered deliverables.

1. In the QGIS project preview, use **QGIS project** to choose a project, or select **Open this project file** when offered. Mode B renders the first frame automatically using the valid saved extent or the full layer extent. If no frame appears, use **Set map extent** and **Render map**.
2. Pick a **Layer**, expand **Layer style**, choose a **Color ramp**, and click **Apply style**. The canvas redraws. Use **Save project** to publish project edits. If Studio offers **Recover draft** or **Discard draft** on reopen, confirm which state you want before continuing. [Project recovery](../../packages/gis/qgis-studio/README.md#switch-projects-and-recover-edits)
3. Choose a visible vector layer and click a feature on the canvas to highlight it and update **Attributes**. Ticking a row updates the map highlight. For a verified canvas pick, check its layer and feature summary and click **Attach selection**. The draft carries the selection's nonce, and the preview shows the time remaining until `expiresAt`. Send the draft before expiry. If it expires or a project change makes the pick stale, pick and attach again. [Rendering and selection](../../packages/gis/qgis-studio/README.md#rendering-and-selection)

![Mode B project preview with a selected stream, its attribute row and the attach selection button](../assets/manual/manual-qgis-mode-b-studio.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

In the `map.produce_cartography` card, find **Visual quality checks** and open **PNG from the selected round**. **Last attempted round** (`lastAttemptedRound`) is the final render tried. **Selected round** (`selectedRound`) is the round published. **Stop reason** explains the outcome. The screenshot shows a first round that touches the left edge and a second round that passes and is selected.

| Card field | What it measures |
| --- | --- |
| **Blank area** | Background share of the PNG. The pass limit is 99.5%. |
| **Contrast ratio** | Luminance contrast between the foreground and the background. The pass minimum is 1.5. |
| **Edge clipping**, **Affected edges** | Share of perimeter pixels touched by artwork and the sides touched. A pass requires zero edge contact. |
| **Label overlap** | Share of placed PAL labels with overlapping footprints. A pass requires zero overlap. Unplaced labels are excluded. |

Set `visualQa.maxRounds` between 1 and 3. The default is 3. Visual QA checks the print PNG or the first coverage page preview if the request contains only an atlas. The only automatic adjustment is 1 mm, then 2 mm of extra canvas padding per side on eligible declarative pages with edge contact. The run stops on a pass, no improvement, the round limit or the absence of an applicable adjustment.

![Visual quality checks card showing two rounds, edge clipping falling to zero and the selected layout PNG](../assets/manual/manual-visual-qa-metrics.png)

![Recorded walk-through of a Mode B project preview and the selected visual quality check result](../assets/manual/manual-demo-qgis-visual-qa.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## Verify deliverables and scientific limits

Open the published files and use their receipts to tie the checks to the exact outputs.

| Check | What to verify |
| --- | --- |
| Horn slope and aspect | For independent numeric readback, use `terrain.derive` for each operation. Check that the GeoTIFF is Float32 and matches the input grid and CRS, that slope is in degrees and that downslope aspect is clockwise from grid north. The tool recomputes the Horn angles and valid mask. Check the receipt's NoData counts, vertical reference and output SHA-256. [Horn verification](../../packages/gis/terrain-derivatives/README.md#usage) |
| Fill and routing | Check the filled DEM's CRS, north-up square-pixel grid, elevation unit and declared `VERTICAL_DATUM` against the source. The Processing recipe preserves the source grid and copies the datum when present. D8 direction, accumulation and basin labels share the grid and measure routing or IDs. Inspect the stream threshold and drainage at raster and NoData edges. The Processing hydrology recipes accept up to 262,144 cells. |
| PNG and JSON receipts | `map.produce` returns a PNG receipt with dimensions and SHA-256. Use its fixed layout for a same-CRS vector overlay or use the unified tool for a styled multilayer layout. `map.produce_cartography` returns a JSON receipt for `production.json`, with hashes for the published files including the selected PNG. Check the Chinese text, labels and legend in the actual map. |
| Names for delivery | Use an ASCII GeoPackage table name such as `streams` for Processing and the fixed overlay map, and a new ASCII PNG such as `terrain.png` at the workspace root for the fixed layout. Use ASCII logical layer IDs and a new `runs/name` with an ASCII directory name for the unified layout or atlas. If packaging a supported PNG and vector result with `gis.delivery.export`, use a new root ZIP such as `Terrain-map.zip`. Its stem starts with an ASCII letter and can add up to 80 ASCII letters, digits, underscores or hyphens. Keep display titles and legends in UTF-8. |
| GeoPDF and exact bytes | For `map.atlas.export` or the atlas in `map.produce_cartography`, use a static, checkpointed GeoPackage with no active SQLite sidecars. Planning and export verify the same SHA-256-pinned input bytes. Check the page count, coverage IDs and hashes in `atlas.json` for the standalone tool or `production.json` for the combined tool. Each `page-001.geo.pdf`-style page must reopen through the GDAL PDF driver with the requested CRS and a usable geotransform. Export requires a driver with creation and readback support. [Atlas export checks](../../packages/gis/map-atlas/README.md#atlas-exports) |

Confirm that the DEM resolution and drainage extent suit the study. Terrain routing represents the supplied elevation surface. Visual QA measures page readability. Review the scientific interpretation and each atlas page before delivery.

Host Xpra is optional and serves Mode A desktop streaming. The host `gdal_translate` executable is optional for manual raster conversion. Terrain readback and GeoPDF validation use the configured worker's GDAL bindings and drivers. [Host diagnostic checks](../../scripts/gis-doctor/README.md)

<a id="recover-from-common-errors"></a>

## Recover from common errors

Read the tool result or preview message before changing inputs. Use a fresh destination when retrying a publication.

| Symptom | Fast recovery |
| --- | --- |
| Mode A reports `MISSING_HELPERS` | Missing host `xpra`, Xvfb or QGIS makes the probe return `fallbackMode: mode-b`. The workbench automatically offers the existing Mode B preview. If only the HTML5 assets are missing, the probe reports `XPRA_HTML5_UNAVAILABLE` with the same fallback. |
| Processing is unavailable or the executable pin fails | A missing `GIS_QGIS_PROCESSING_SHA256` disables the Processing entry. Invalid syntax can raise `INVALID_QGIS_DIGEST`. A digest for different worker bytes fails backend verification. After correcting the executable digest, restart the Host. On desktop, fully quit and relaunch the entire Launcher from the updated environment. Its resident Core inherits the digest at startup, so restarting one instance cannot refresh it. |
| `ASSET_SNAPSHOT_DRIFT` after switching recipes | Recheck the [recipe catalog](#prepare-data-and-activate-capabilities) and supply its digest in `assetSnapshotDigest`. Keep the executable digest unchanged. |
| DEM grid or vertical reference is refused | For a rotated grid or non-square pixels, prepare a north-up square-pixel GeoTIFF in a projected EPSG CRS in metres. A missing or unknown required declaration in `hydro.flood_scenario` returns `VERTICAL_DATUM_UNRESOLVED`. Find the reference in the source metadata before retrying. For Processing fill-sinks, a missing datum is allowed by the tool. Ask the AI to stop if the datum cannot be verified for this workflow. |
| `MISSING_GLYPH` or unreadable Chinese text | Install a font that covers the required characters in the renderer's runtime, then rerender and inspect the title and legend. |
| `selectedRound` precedes `lastAttemptedRound` | A later round regressed or tied the earlier round. `no_improvement` keeps the earlier best PNG. Review that file and its metrics before approving any further changes. |
| Atlas export refuses a changed input | Finish edits, checkpoint and close the GeoPackage, then rerun planning and export against the stable file. A changed snapshot invalidates the export. If the PDF driver reports `GEOPDF_UNAVAILABLE`, use a worker with PDF creation and readback support. |
