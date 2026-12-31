---
description: "Attach 2D selections, review map images, pick WebGL2 terrain coordinates, and produce georeferenced atlases in QGIS Studio."
---

# Data Visualization, Interaction and Cartography

English | [中文](visualization-studio.zh.md)

Attach a map or table selection to the conversation, review a rendered map, or pick a point on a 3D terrain mesh. Use the embedded QGIS Mode B preview for cartography and GeoPDF delivery, or hand off to Mode A when you need a desktop editing session.

**Reading map**

- [Prerequisites and integrated packs](#prerequisites-and-packs)
- [Data preview and layer comparison](#data-preview-and-layer-comparison)
- [2D map selections and visual review](#map-selection-and-visual-review)
- [3D terrain picking with WebGL2](#webgl2-3d-terrain-picking)
- [QGIS Mode B cartography and GeoPDF atlases](#qgis-mode-b-cartography)
- [World choropleth from GeoJSON and CSV](#world-choropleth)
- [Automatic visual QA and optional model review](#cartography-visual-qa)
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

In [Content center](creation-mode.md#gis-content-center), the host owner can inspect one asset pack by exact version or digest through `gisAssetRegistry/inspectPack`. The read-only summary is limited to 2 KiB of JSON and 12 file types. Use **Open Assets tab** for existing asset actions such as installation and rollback. LiveShare viewers are denied Content center access and pack inspection.

The Content center uses the workbench's light or dark theme. In a narrow sidebar, category controls fit in two columns and metadata values wrap below their labels.

<a id="data-preview-and-layer-comparison"></a>

## Data preview and layer comparison

In the Web workbench or the workbench opened by the Desktop Launcher, preview a workspace file or a GIS tool output. Choose **Browse workspace** or enter a relative path, then select **Add layer**. Check the coordinate reference system (CRS) and units for both the primary and overlay layers before comparing.

- **Vector.** In Swipe mode, MapView picks features only where their layer is drawn on the visible side of the divider. Side-by-side mode uses two canvases and picks from the layers shown on the clicked canvas. The preview reads projected linear units and their conversion to metres from GDAL OSR. Geographic coordinates display in degrees. If CRS or units cannot be resolved reliably, view the layer on its own. Compatible overlays are reprojected to the primary CRS.
- **Raster.** Comparison aligns the overlay to the primary preview extent and pixel grid. `no-overlap` means the overlay has no coverage in the current window. `all-nodata` means the coverage intersects but the aligned sample contains no valid pixels. Check the comparison window and source masks before interpreting the result.
- **Histograms and sampling.** Each preview band has a 32-bin histogram, value range, and valid sample count. For RGB previews, use the band selector to inspect statistics for each channel. Check the sampling rates and feature and vertex draw-budget banners. Compute full-layer statistics separately.
- **Rendering and accessibility.** MapView batches draws using `requestAnimationFrame` and reuses offscreen layer buffers while the swipe divider moves over the same view and layers. The workbench supports `forced-colors` for map controls, status indicators, and histograms through the system palette.

### Appearance and workbench density

In **Settings → General**, use **Theme preset** to choose **Cartographic Classic**, **Warm Survey**, or **High-Contrast Field**. The workbench text and background palettes meet WCAG AA contrast for light and dark schemes. Use **Workbench density** to choose **Compact** (`compact`), **Default** (`default`), or **Comfortable** (`comfortable`) to adjust spacing and text size independently of the palette.

<a id="map-selection-and-visual-review"></a>

## 2D map selections and visual review

1. Select features on the map or rows in the attribute table, using 1–1,000 unique feature IDs (FIDs) from one layer. Click **Attach selection** to add the selection to the current draft.
2. Choose a suggested question to add the selection and editable text. Suggestions require an unchanged empty draft and can reuse the same valid selection already attached to it. `AttachSelection` preserves existing text and other attachments, and the Host-issued attachment `nonce` is valid only in the originating session. Review, edit, and send the draft yourself.
3. If the attachment expires, remove it, clear the selection, and pick again. On send, the host rechecks the session, identity, and selection snapshot. Verify the reported names, feature types, or counts against the current source. Review the four digests before starting a derived job. [Approval basics](operations.md#use-the-workbench-and-review-approvals)

> Give me the name and feature type of the attached record.

![Sichuan settlement selected on the map and in the attribute table](../assets/manual/map-feature-selection.png)

**Detail pages.** `selectionPolicy.maxDetailFeatures` sets the number of features per detail page (1–32, default 8). `selectionPolicy.maxDetailAttributes` caps attributes per feature (1–24, default 6). When the selection exceeds the feature limit or its details exceed the snapshot size, the attachment contains `featureCount`, `bbox`, and `detailReference` with `version` and `offset`. Choose **Attach details from feature** to attach subsequent pages. A page may be shortened to fit, and a feature may report `omittedAttributes`.

**QGIS Studio selections.** Interactive selection accepts up to 1,000 FIDs in `select_features.fids`. The chat attachment for a picked selection accepts up to 8 FIDs in `selection.fids`. The data-preview click-back path requires the list to include the primary FID when the list is present.

**Selection budget.** `selectionTurnBytes` is an integer from 1 to 32,768, default 32,768 UTF-8 bytes. The budget counts the full serialized selection attachments cumulatively across the turn. When the budget is exceeded, attachments are dropped from the tail and the omission count is reported.

The session controller allows 8,192 B per snapshot and up to 1,024 pending receipts per process. A turn that submits selection receipts can use 1–4 distinct nonces, each valid for 300 s (300,000 ms). The controller rechecks the session, authenticated principal, and snapshot on submit. Invalid or expired receipts raise `session/attachment-invalid` with `reason=SELECTION_INVALID`.

Attach the rendered PNG and check the title, legend, scale bar, and labels at the intended display size. Check the reply against the rendered image.

> Review this preview for legible entrance names, missing glyphs, and overlaps. Check the title, legend, and colors at the intended display size.

![Review of the attached starter map](../assets/manual/map-vision-review.png)

When shading parcels by intersecting building count, retain zero-count parcels and check that the legend includes the maximum count in the output. Coverage uses clipped building area divided by parcel area. [Parcel calculations](domain-recipes.md#vector-and-spatial-sql)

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

The embedded QGIS pane follows the active workbench theme, including the badges for saved and unsaved changes.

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

<a id="world-choropleth"></a>

### World choropleth from GeoJSON and CSV

1. Validate the boundary GeoJSON with `dataset.schema_validate`. For a single layer, omit `layer` or use the filename stem. Use `keepFields` to retain the exact fields you need, including the spatial join key. The tool selects fields before enforcing the configured 64-field pack limit, with up to 512 source fields. A layer containing only 2D Polygon and MultiPolygon features can be read as MultiPolygon.
2. Join the indicator CSV with `dataset.attributes.clean`. Use `columnAliases` to shorten headers before the 63-character name check. Column names must be unique ignoring case. Choose `joinMode: "left"` to keep unmatched polygons, including those with repeated unmatched keys such as `-99`. Mark CSV-derived targets nullable to store NULL for those polygons. The join rejects duplicate nonblank CSV keys after normalization. Leave `joinMode` unset for a strict one-to-one match. Use `map_null` for blank or sentinel values such as `NA` before numeric conversion. Check the `matchRate` counts for unmatched polygons, matches with missing values and unused CSV rows. [Intake and join options](../../packages/gis/schema-clean/README.md#use-this-package)
3. Pass the cleaned vector layer to `map.produce_cartography`. Set `styles[].kind` to `graduated` and `field` to the numeric indicator. Omit `values` to classify the layer field. Choose `quantile`, `equal` or `manual`, set `k` and one symbol per class, and provide `breaks` for `manual`. Use `noDataLabel` or `noDataColor` to customize the NULL legend entry.
4. For global `EPSG:4326` data, use `EPSG:8857` (WGS 84 / Equal Earth Greenwich) in the primary layout frame. Set a metre extent such as `[-17500000, -8600000, 17500000, 8600000]`, add a `scaleBar` in the layout for a km scale, and leave room for the full legend. Check `layout.png` and the breaks and counts in `production.json` under `classifications`. [Cartography options](../../packages/gis/map-production/README.md#use-this-package)

<a id="cartography-visual-qa"></a>

### Automatic visual QA and optional model review

**Deterministic checks.** `map.produce_cartography` uses up to three rounds (`visualQa.maxRounds`, default 3). It measures overlap, counts placed and unplaced labels, and checks required legends and scale bars for validity and clipping. It checks that map extents remain valid and unclipped. Atlas checks align every page by feature ID and order and compare extents, label retention, legend and scale bar integrity page by page. A regression on any page blocks that revision. Use the worst-page measurements alongside the overall pass flag.

**Atlas preview files.** `atlasQaPolicy.mode` controls which PNGs are kept. `smart` (default) keeps up to the first, middle, and last pages. `even` samples evenly. Both respect `maxPages` (1–24, default 3). `all` keeps every PNG and refuses jobs above 24 pages or 128 KiB for the QA PNGs and `production.json` combined. In `manifest.visualQa.atlas`, `passed` covers every page and `coverage.complete` indicates whether every page has a saved PNG.

**Opt-in semantic critique.** Map-image egress is off by default. To request vision-language model (VLM) review, set `semanticQa.allowImageEgress` to `true` in the Launcher policy, list the exact vision model in `visionModels`, set its explicit image-capable rates, and request `semanticQa.enabled`. The Host enforces time, image size, output token, and cost limits. The model reviews the PNG read-only with `tools: []` and treats map text as untrusted data. The session audit records the request and PNG reference before dispatch, then records the critique. [Launcher policy](../../packages/gis/launcher-core/README.md#host-policy)

**Single-page revision and publication.** Retries for the same session and output directory share one critique and at most one candidate render. Atlas supports read-only critique. For a single page, the schema binds edits to the baseline revision and layout item IDs. It accepts only position changes up to ±20 mm, size changes up to ±10 mm, and font size changes up to ±4 pt per item. The Host independently reads back the candidate rendered in a fresh sandbox. It selects the candidate only if it preserves the checked quality metrics, then atomically publishes one complete bundle with its manifest and receipt. Check `selectedBundle` in the manifest.

**Failure handling.** Review fails open to the checked deterministic result, with `semanticQaSkippedReason`, when egress is denied, vision is unavailable, the provider is offline, time or budget runs out, or the response fails schema validation. Cancellation, authentication failure, and failed artifact readback stop publication. If publication reports an unknown outcome, stop and inspect the destination before retrying.

<a id="stream-the-optional-mode-a-desktop"></a>

## Optional Mode A desktop streaming

Mode B provides headless PyQGIS preview and Processing. CLI, API, and MCP remain first-class ways to work. For Mode A, prepare a `.qgz` project with workspace-relative layer paths on Linux with QGIS, Xvfb, Xpra with HTML5 assets, and Bubblewrap. Save or discard Mode B edits before handover.

If the host lacks `xpra` or its HTML5 client, desktop streaming is unavailable. On a configured QGIS host, use Mode B for preview and Processing.

For desktop-launched instances, the launcher binds QGIS `trustedRoots` to the active instance's canonical workspace. Its asset registry uses the sibling `assets` directory. Use the active instance workspace for handover.

Mode A opens a private project copy under kernel-enforced `L1_BWRAP` isolation with private mount, PID, IPC, and network namespaces and a private display. Mode B preview and editing pause during handover. If isolation cannot start, `ISOLATION_UNAVAILABLE` blocks the launch with zero fallback to host execution. The read-only Web viewer receives one-way `QGF1` PNG frames and forwards no keyboard or pointer input.

**Computer Use (Beta)** is opt-in. In the Web Workbench, open the **Floating Companion Overlay (Beta)** via **Desktop companion** after handover and acquire the exclusive lease. Only one controller can hold it. Review the pending action and redacted target before approving or rejecting a click, text entry, or hotkey. Each approval is single-use and bound to the current frame, target, and lease. The redacted audit timeline shows actions and outcomes without storing screenshots or typed text. LiveShare viewers are permanently denied access to the Mode A viewer and Computer Use controls.

Select **Emergency stop** to atomically revoke the lease and approvals and block pending project commits. The Host disconnects the stream, stops the isolated desktop, and quarantines uncertain outcomes. Inspect any unconfirmed shutdown or write before resuming. To finish normally, save approved desktop edits and commit the reviewed copy, or abort to discard the copy. [Desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover)

The first-party **Isolated Browser Bridge (Beta)** starts a fresh Linux Chromium instance for Host integrations. It uses its own profile under `L1_BWRAP`, preserves the Chromium sandbox, and never connects to a host Chrome DevTools Protocol (CDP) endpoint. Review screenshots and approve each action, including navigation. The default `offline-local` mode serves only supplied local pages. With explicit `authorized-network` opt-in, the Host fetches documents only from allowlisted origins and vetted public IPv4 addresses, including on redirects. Chromium stays in its private network namespace. If isolation is unavailable, launch fails closed with `ISOLATED_BROWSER_UNAVAILABLE`.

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
| Final map publication returns admission-stage `RESOURCE_BUSY` | The Broker refused the final publication before it started. | Check the capacity report and active leases before resubmitting. If publication or cleanup is uncertain, stop publishing and inspect the destination and cleanup state. [Publication and recovery](../../packages/gis/map-production/README.md#publication-and-recovery) |
| `OUTPUT_QC_FAILED` | Cartography outputs failed independent readback checks. | Inspect the output files and manifest before regenerating the atlas or using any result. |
| Extent clip fails with `BACKEND_ERROR` | `gdal:cliprasterbyextent` uses `qgis_process` and may need `gdal_translate` on the native worker's `/usr/bin:/bin` PATH. | Run `gis-doctor` or rerun the check in **Settings → Diagnostics**, compare the host and worker PATH results, and install the missing command. |
| `DIRTY_PROJECT` | The Mode B preview has pending edits. | Save or discard those edits before restarting handover. |
| `UNTRUSTED_WORKSPACE` | The session workspace failed the instance trust check. | Reopen the session from the active instance's trusted workspace. |
| `CLOSED` / `NO_QGIS_PROJECT` | The session has no open QGIS project. | Open an approved `.qgz` or `.qgs` in Mode B if the task needs a project. For standalone datasets, use file or format tools. |
| `QGIS_VIEWER_UNAVAILABLE` / `MODE_A_UNAVAILABLE` | The optional desktop viewer cannot start. | Abort any pending handover and use Mode B with an approved project and offscreen PyQGIS. For Mode A, check Xpra and its HTML5 client and rerun Doctor. |
| `ISOLATION_UNAVAILABLE` or `MODE_A_FAILED` | Linux isolation could not start or the isolated desktop failed. | Check the [Mode A requirements](#stream-the-optional-mode-a-desktop), including Bubblewrap and user namespaces. If handover started, abort it to return to Mode B. |
| `CAS_CONFLICT` or `WRITE_UNKNOWN` | The original project changed or the result of publication is uncertain. | On conflict, abort the copy and check the original. On unknown outcome, stop editing and verify the saved file before reopening. |

For preview `RESOURCE_BUSY`, check active leases. If the UI reports an unavailable runtime or engine, ask the operator to check the sandbox and service logs. On `CLEANUP_FAILED` or `OUTCOME_UNKNOWN`, wait for the operator to confirm cleanup and lease state. In QGIS Studio, correct invalid arguments before resubmitting. For a stale project lease or runtime failure, check the current project and environment first.

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

Map review checks visible content at the selected scale. Verify GIS files independently for geometry, CRS, and extents. Terrain picking describes the registered mesh in its local frame. GeoPDF export produces independently georeferenced single-page files, and the host owns any combined file and its final readback.

See [QGIS catalog recipes](domain-recipes.md#qgis-catalog-recipes) for `qgis_process` and [Creation Mode](creation-mode.md#author-and-trial-extensions) for signed custom QGIS scripts and models.
