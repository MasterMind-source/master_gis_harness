---
description: "Attach 2D selections, review map images, pick WebGL2 terrain coordinates, and produce georeferenced atlases in QGIS Studio."
---

# Data Visualization, Interaction and Cartography

English | [中文](visualization-studio.zh.md)

Attach a map or table selection to the conversation, review a rendered map, or pick a point on a 3D terrain mesh. Use the embedded QGIS Mode B preview for cartography and GeoPDF delivery, or hand off to Mode A when you need a desktop editing session.

**Reading map**

- [Prerequisites and integrated packs](#prerequisites-and-packs)
- [2D map selections and visual review](#map-selection-and-visual-review)
- [3D terrain picking with WebGL2](#webgl2-3d-terrain-picking)
- [QGIS Mode B cartography and GeoPDF atlases](#qgis-mode-b-cartography)
- [Optional Mode A desktop streaming](#stream-the-optional-mode-a-desktop)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries and next steps](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## Prerequisites and integrated packs

Use an authorized, writable workspace and register inputs and output directories before rendering. Mode B opens trusted `.qgs` or `.qgz` projects with readable local layers. For Mode A handover, use a `.qgz` project with workspace-relative layer paths. Install required glyphs in the rendering environment, for example Noto Sans CJK SC. [Workbench prerequisites](operations.md#choose-and-verify-packs)

| Task | Signed integrated packs and inputs |
| --- | --- |
| Map and table selections | `gis-pack-foundation.dspack` with vector preview enabled. Stage OpenStreetMap settlements from Dujiangyan through Yingxiu to Wenchuan as a GeoPackage in `EPSG:32648`. |
| Parcel cartography | `gis-pack-scenario-parcel-map.dspack` brings vector-data and cartography-pro. Use a PyQGIS/GDAL renderer with Chinese font coverage. The starter map uses `EPSG:32654` entrance points, flood polygons, and DEM. The Lower Manhattan count map uses clipped NYC Open Data parcels and building footprints in `EPSG:26918`. |
| Terrain preview | `gis-pack-3d-pointcloud.dspack`, compatible PDAL for point-cloud preparation, a projected metre DSM grid, and a WebGL2 browser. The New York example uses USGS 3DEP LAZ and an uncompressed LAS 1.2 point-format 1 subset. |
| Minjiang watershed atlas | `gis-pack-scenario-watershed-map.dspack` brings terrain-hydro and cartography-pro. Add `gis-pack-qgis.dspack` for the QGIS backend. Prepare the clipped Copernicus GLO-30 DEM in `EPSG:32648` with north-up square metre pixels, declared NoData, and EGM2008 datum. Include aligned OSM main stem and towns, sub-basins, lightweight layout DEM, and two named atlas coverage features. |

In the Content center, the host owner can inspect one asset pack by exact version or digest through `gisAssetRegistry/inspectPack`. The read-only summary is limited to 2 KiB of JSON and 12 file types. Use **Open Assets tab** for existing asset actions such as installation and rollback. LiveShare viewers are denied Content center access and pack inspection.

<a id="map-selection-and-visual-review"></a>

## 2D map selections and visual review

1. Select features on the map preview or rows in the attribute table. `DatasetPane` accepts 1–1,000 unique feature IDs (FIDs) from one layer. Click **Attach selection (添加选择到对话)** and check the attachment label in the draft before sending.
2. If the Dujiangyan selection has expired, remove its attachment, choose **Clear and select again**, pick Yingxiu, and attach the replacement. The host rechecks file digests and workspace revision on send. Verify the reply identifies Yingxiu Town and matches the current source record.
3. For local counts, name the spatial subset, such as the Minjiang buffer or sub-basin join. The 1 km buffer example returns 13 settlements, and the join retains 312 named settlements with 0 unmatched. Cross-check names, types, and counts against the source. Review the four approval digests before starting a derived job. [Approval basics](operations.md#use-the-workbench-and-review-approvals)

> Give me the name and feature type of the attached record.

![Sichuan settlement selected on the map and in the attribute table](../assets/manual/map-feature-selection.png)

**Detail pages.** `selectionPolicy.maxDetailFeatures` sets the number of features per detail page (1–32, default 8). `selectionPolicy.maxDetailAttributes` caps attributes per feature (1–24, default 6). When the selection exceeds the feature limit or its details exceed the snapshot size, the attachment contains `featureCount`, `bbox`, and `detailReference` with `version` and `offset`. Choose **Attach details from feature** to attach subsequent pages. A page may be shortened to fit, and a feature may report `omittedAttributes`.

**QGIS Studio selections.** Interactive selection accepts up to 1,000 FIDs in `select_features.fids`. The chat attachment for a picked selection accepts up to 8 FIDs in `selection.fids`. The data-preview click-back path requires the list to include the primary FID when the list is present.

**Selection budget.** `selectionTurnBytes` is an integer from 1 to 32,768, default 32,768 UTF-8 bytes. The budget counts the full serialized selection attachments cumulatively across the turn. When the budget is exceeded, attachments are dropped from the tail and the omission count is reported.

The session controller allows 8,192 B per snapshot and up to 1,024 pending receipts per process. A turn that submits selection receipts can use 1–4 distinct nonces, each valid for 300 s (300,000 ms). The controller rechecks the session, authenticated principal, and snapshot on submit. Invalid or expired receipts raise `session/attachment-invalid` with `reason=SELECTION_INVALID`.

Attach the rendered PNG inline and review it at the intended display size. Check the reply against the rendered image. The starter example flags missing glyphs near the scale bar or footer and an entrance label crossing the orange flood boundary.

> Review this preview for legible entrance names, missing glyphs, and overlaps. Check the title, legend, and colors at the intended display size.

![Review of the attached starter map](../assets/manual/map-vision-review.png)

The Lower Manhattan map shades 799 parcels by the number of intersecting buildings. Keep the 16 parcels with zero intersections in the map and check that the legend reaches the observed maximum of 11. The count measures building contacts, and coverage uses the clipped footprint area divided by parcel area. [Parcel calculations](domain-recipes.md#vector-and-spatial-sql)

![Lower Manhattan parcels shaded by building-intersection count](../assets/showcase/parcel-map.png)

<a id="webgl2-3d-terrain-picking"></a>

## 3D terrain picking with WebGL2

1. Start with a registered DSM in a projected metre CRS. Record its checksum, CRS, height unit, and vertical datum. The New York example uses `EPSG:26918`, 583,720–584,200 m E and 4,507,520–4,507,920 m N, a 4 m grid, and a 6 m search radius. [Point-cloud preparation](domain-recipes.md#pointclouds-and-photogrammetry)
2. Convert the DSM to GLB and approve the exact GLB digest. Match the GLB and viewer digests, DSM checksum and CRS, mesh triangle count, frame, origin, and units against the receipts. [Viewer setup](../../packages/gis/3d-web/README.md)
3. Orbit or zoom in WebGL2, then click the surface. Picking intersects the gridded triangle mesh and reports local X/Y/Z in metres to 3 decimal places. Click **Attach selection** and send before the countdown expires. To cancel, clear the selection and remove any draft attachment. If it expires, pick again before sending.

> Prepare a browser preview of the registered DSM as a terrain mesh and report its local frame and units.

**Expected result.** The WebGL2 preview returns local surface coordinates. A mesh hit gives the gridded surface position. Raw LAZ returns and their elevations require separate point-cloud inspection. Mark unresolved CRS, height units, or vertical datum as unknown.

![WebGL2 terrain mesh preview with a local surface selection](../assets/manual/terrain-viewer.png)

<a id="qgis-mode-b-cartography"></a>

## QGIS Mode B cartography and GeoPDF atlases

### Embedded preview and draft rendering

1. Open the Minjiang project in the embedded Mode B preview. Enable multi-layer print layout and atlas tools, and set the landscape map extent to the lightweight DEM.
2. Stack sub-basins, the Minjiang main stem, and towns over the elevation layer. Set title `岷江走廊` and add a legend and scale bar.
3. Render a PNG and inspect it before requesting revisions.

> Render a landscape map titled 岷江走廊 using the prepared terrain, sub-basins, river, and towns. Save a PNG with a legend and scale bar.

**Expected result.** The PNG covers the full terrain extent with all requested layers and cartographic elements.

![Minjiang project preview, terrain layers, and georeferenced map outputs](../assets/showcase/watershed-map-review.webp)

### Visual review and atlas export

1. Attach the draft PNG. Hide opaque sub-basin fills and order layers top-to-bottom as towns, main stem, elevation.
2. Attach the revision. Set the title to `四川岷江走廊地形与水系图`, place the legend on the right, and align `汶川、映秀、都江堰` in one line beneath the legend clear of the map frame.
3. Attach the final PNG to check glyph coverage and overlaps. Set up the Wenchuan and Dujiangyan coverage pages and use index extent 325,000–425,000 m E and 3,370,000–3,530,000 m N.
4. Export one GeoPDF per coverage feature. Check result cards for project, layer name, geometry type, CRS, units, and output paths. Reopen the rasters, vectors, and both pages in an independent GIS reader and verify geometry, page names, main and index maps, CRS, and georeferenced extents. When a combined two-page GeoPDF is required, assemble it on the host from the checked pages and verify both pages again. [Atlas export](../../packages/gis/map-atlas/README.md#usage)

> Check the attached revision for overlapping labels or missing Chinese characters. Export one GeoPDF per atlas area using the configured index extent.

**Expected result.** Three visual reviews cover the draft, revision, and final layout. Wenchuan and Dujiangyan each have an independently verified single-page GeoPDF.

![Revised Minjiang map and links to the two GeoPDF pages](../assets/manual/watershed-map-review.png)

**Automatic atlas QA.** For atlas outputs from `map.produce_cartography`, set `atlasQaPolicy.mode` to `smart` (default), `even`, or `all`. `atlasQaPolicy.maxPages` is an integer from 1 to 24, default 3. The policy applies to automatic PNG inspection. The GeoPDF steps above cover manual review and host assembly.

- `smart` checks up to three pages. It takes the first, middle, and last pages when at least three fit. The middle page has zero-based index `floor((N-1)/2)` for `N` total pages. A sample of one takes the first page, and a sample of two takes the first and last.
- `even` takes `k = min(N, maxPages)` pages at zero-based indices `floor(i*(N-1)/(k-1))` for `i` from 0 to `k-1`. For `k=1`, it takes the first page.
- `all` checks every page and ignores `maxPages`. It refuses the run with `ATLAS_QA_PAGE_LIMIT` above 24 pages or `ATLAS_QA_BUDGET_EXCEEDED` if the QA PNGs and `production.json` together exceed 128 KiB.

`manifest.visualQa.atlas` records `mode`, `maxPages`, `totalPageCount`, `coverage` (`inspectedPageCount`, `ratio`, `complete`), `pages`, and `passed`. The first page uses `atlas-preview.png`. Later inspected pages use their page number, for example `atlas-qa-003.png`. `passed` applies to the inspected pages. Check `coverage.complete` to confirm every page was inspected. `visualQa.maxRounds` independently allows 1–3 rounds, default 3.

<a id="stream-the-optional-mode-a-desktop"></a>

## Optional Mode A desktop streaming

Mode B provides headless PyQGIS preview and Processing. For Mode A streaming, prepare a `.qgz` project with workspace-relative layer paths and configure host QGIS, Xvfb, Xpra with HTML5 assets, and a compatible viewer. Probe helpers before handover. Save or discard pending Mode B edits before handing over the project.

Mode A edits a private copy while Mode B preview and edits are suspended. Save desktop edits before committing the reviewed copy, or abort the handover to discard it. A successful commit or abort reloads Mode B at a new project revision. [Desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover)

QGIS Studio manages project preview and desktop streaming. The separate `qgis-desktop-mcp` connector appears under **MCP connectors** in the Content center when mounted for the session. The host owner can reconnect or disconnect it through `setConnectorState`. For both manual and automatic reconnects, MCP stops accepting new requests, waits for pending work to settle, and confirms closure of the old transport before starting a new connection. A drain timeout or unconfirmed closure stops the reconnect.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom or code | Cause | Recovery |
| --- | --- | --- |
| Map, table, or terrain selection expired | The draft refers to an outdated selection or the terrain countdown elapsed before sending. | Remove the stale attachment, clear the selection, pick again, and send before expiry. |
| `SELECTION_INVALID` | The receipt expired, failed verification, or exceeded a session-controller limit. | Refresh the preview, attach fresh selections within the limits, and send before expiry. |
| `STALE` or `INVALID_GEOMETRY` on selection | The preview or detail reference is out of date, or the requested geometry or IDs are invalid. | Refresh the preview and select valid, unique features from one layer before attaching again. |
| `QUEUE_LIMIT`, `CANCELLED`, or `STALE` on `data-preview` | Thumbnail and dataset requests share 4 active slots and 64 waiting slots. Requests can also be cancelled or become stale. | Wait for a free slot if the queue is full. Refresh stale data or retry a cancelled request if it is still needed. |
| Terrain viewer refuses to open or authorize | WebGL2 is unavailable or the GLB digest lacks approval. | Use a WebGL2 browser and match the approved GLB and viewer digests to the receipt. |
| Terrain obscured in draft | Opaque sub-basin fill. | Hide the fill, place towns and river above the DEM, and rerender. |
| Missing Chinese glyphs or overlapping labels | Font coverage is incomplete or the layout is crowded. | Install a CJK font in the rendering runtime, adjust labels or layout, and re-review the PNG. |
| GeoPDF georeferencing differs on readback | Page CRS, main or index map extent, or host assembly differs from the reviewed layout. | Check both map items and reopen each single-page GeoPDF independently before rebuilding and verifying the combined file. |
| `INVALID_ATLAS_QA_POLICY` | The atlas sampling policy has unsupported fields or values. | Check the policy mode and the integer `maxPages` range. |
| `ATLAS_QA_PAGE_LIMIT` or `ATLAS_QA_BUDGET_EXCEEDED` | All-page QA exceeds the page limit or the combined PNG and manifest byte budget. | Reduce page count or preview size, or choose a sampling mode when partial coverage is sufficient. |
| `OUTPUT_QC_FAILED` | Cartography outputs failed independent readback checks. | Inspect the output files and manifest before regenerating the atlas or using any result. |
| Extent clip fails with `BACKEND_ERROR` | `gdal:cliprasterbyextent` uses `qgis_process` and may need `gdal_translate` on the native worker's `/usr/bin:/bin` PATH. | Run `gis-doctor` or the Launcher Environment check, compare the host and worker PATH results, and install the missing command. |
| `DIRTY_PROJECT` | The Mode B preview has pending edits. | Save or discard those edits before restarting handover. |
| `MODE_A_UNAVAILABLE` or `MODE_A_FAILED` | Missing helpers such as `xpra` typically report `MODE_A_UNAVAILABLE`. A desktop launch or later failure can report `MODE_A_FAILED`. | Check [Mode A requirements](#stream-the-optional-mode-a-desktop), including the project format and paths. If handover started, abort it to return to Mode B. |
| `CAS_CONFLICT` or `WRITE_UNKNOWN` | The original project changed or the result of publication is uncertain. | On conflict, abort the copy and check the original. On unknown outcome, stop editing and verify the saved file before reopening. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

Map review checks visible content at the selected scale. Verify GIS files independently for geometry, CRS, and extents. Terrain picking describes the registered mesh in its local frame. GeoPDF export produces independently georeferenced single-page files, and the host owns any combined file and its final readback.

See [QGIS catalog recipes](domain-recipes.md#qgis-catalog-recipes) for `qgis_process` and [Creation Mode](creation-mode.md#author-and-trial-extensions) for signed custom QGIS scripts and models.
