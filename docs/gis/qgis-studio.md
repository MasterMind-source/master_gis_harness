# QGIS Studio and professional cartography

English | [中文](qgis-studio.zh.md)

Enable `gis-qgis-studio` for a trusted local project and `gis-qgis-layout-bridge` to exchange layer styles and layout templates with the same project. Use the QGIS pack alongside the professional cartography pack when you need both project editing and map production.

## Edit a project in Mode B

In QGIS preview, choose an approved `.qgz` or `.qgs` from the Session workspace. Studio closes the current worker before opening another project and retains any saved draft. Open only trusted projects, layers and style documents. Mode B uses a private QGIS profile for settings and caches and runs without an OS sandbox.

Adjust layer opacity, color ramps and classification, or filter a vector layer by expression. Select features in the attribute table or on the map and see the selection in both views. Attach a verified selection to the conversation. If a project edit makes the selection stale, refresh the view and pick again. Inspect print layout items and fine-tune text, map extent or scale within the supported controls. See [rendering and selection](../../packages/gis/qgis-studio/README.md#rendering-and-selection).

Persistent edits update a crash draft while the saved project stays intact. After a worker restart or when reopening a project, choose **Recover draft** to load a matching draft or **Discard draft** to return to the saved project. Studio checks the saved project digest before recovery or publication. **Save project** publishes the edited project and clears the draft. See [project switching and recovery](../../packages/gis/qgis-studio/README.md#switch-projects-and-recover-edits).

## Stream the optional Mode A desktop

Mode A requires QGIS, Xvfb and Xpra with HTML5 support, plus a viewer supplied by the embedding app. The Host relays the stream from a private Unix socket. If the desktop prerequisites are unavailable, continue in Mode B. Desktop access is limited to the Session owner with a matching origin and a short-lived, single-use ticket for the current project lease. See [streaming setup](../../packages/gis/qgis-studio/README.md#desktop-streaming).

Save or discard pending edits before handing a `.qgz` project to Mode A. Studio holds the writer lock across the switch and the desktop edits a private copy. Commit checks that copy and the original digest before publishing the project and reloading Mode B. Changes to copied layer data are discarded. See [desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover).

<a id="run-qgis-processing-recipes"></a>

## Run QGIS Processing recipes

The QGIS Processing tool offers 45 built-in recipes for vector, raster, terrain, hydrology and cartography tasks. For a projected DEM in metres, the watershed recipe can publish the filled elevation raster, D8 flow directions, accumulation, basin labels, stream reaches and a summary, with outlet points on request. Multi-output recipes verify each file separately and publish the full directory atomically. See the [Processing reference](../../packages/gis/ext-qgis-processing/README.md#usage).

Reviewed QGIS Python scripts and `.model3` models can be activated as signed Processing extensions. Select the enabled snapshot explicitly. The Host checks the selected script or model against the supported imports and model children before execution. Processing loads the artifact in an offline OCI sandbox and independently reads the result before publication. See [Processing extension settings](../../packages/gis/ext-qgis-processing/README.md#interaction-details).

## Produce and check maps

With an approved asset registry configured, apply QML styles and QPT layouts by asset ID. Activating or rolling back an asset pack takes effect on subsequent unpinned requests without restarting Studio. Pin the version or snapshot for a repeatable run. Studio and map production record the exact applied asset identities and digests. See [Studio cartography](../../packages/gis/qgis-studio/README.md#cartography).

- [`gis-map-styling`](../../packages/gis/map-styling/README.md) applies vector and raster styles and checks QML/SLD documents. [`gis-map-layout`](../../packages/gis/map-layout/README.md) arranges frames, insets and legends, and exchanges QPT templates.
- [`gis-map-labeling`](../../packages/gis/map-labeling/README.md) uses QGIS placement for collision avoidance, curved labels and CJK text with halos. [`gis-map-atlas`](../../packages/gis/map-atlas/README.md) builds coverage-driven pages and index maps, with high-resolution raster, vector PDF/SVG and GeoPDF exports as configured.
- [`map-production`](../../packages/gis/map-production/README.md) combines the styling, labeling, layout and atlas steps and can apply a verified click-back selection. [`map-compliance`](../../packages/gis/map-compliance/README.md) checks pinned rule packs and always reports `legalStatus: UNKNOWN`. A rule match records a check result. Legal publication requires separate review.
