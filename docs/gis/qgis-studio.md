# QGIS Studio and professional cartography

English | [中文](qgis-studio.zh.md)

Enable `gis-qgis-studio` for a trusted local project and `gis-qgis-layout-bridge` to exchange layer styles and layout templates with the same project. Use the QGIS pack alongside the professional cartography pack when you need both project editing and map production.

## Preview and select in Mode B

Open an approved Session-relative `.qgz` file in the QGIS preview. Mode B renders offscreen on one Qt thread and discards frames superseded by a newer project revision or render request. Select a visible feature and attach it to the conversation. The Host verifies `revision`, `layerId`, `dataDigest` and `fid` against the current project before accepting the selection. Refresh the frame and pick again if the selection is stale.

Preview edits stay in memory. A worker crash invalidates earlier frames and reloads the saved project when recovery succeeds. The private QGIS profile separates settings and caches. Open only trusted projects, layers and style documents because this process has no OS sandbox for untrusted QGIS content. See [rendering and selection](../../packages/gis/qgis-studio/README.md#rendering-and-selection).

## Edit interactively in Mode A

Mode A streams a managed QGIS desktop when the deployment has QGIS, Xvfb and either `xpra` or both `x11vnc` and `websockify`, and the Web host supplies the corresponding viewer. Desktop streaming stays unavailable by default when these dependencies are missing. Mode B remains available. Stream access requires the Session owner, an origin check and a short-lived single-use ticket bound to the project and lease generation.

Handover requires a clean preview. If it has unsaved edits, export needed style or layout documents, then close and reopen the saved project before handover. The Host maintains one advisory writer lock continuously on the local `.qgz` across the mode change. Mode A writes to a private copy. Commit validates the copy, compares the live project’s SHA-256 to the original digest, then atomically replaces the saved archive and reloads Mode B. A compare-and-swap (CAS) conflict preserves the current archive. Data edits in the private desktop workspace are discarded. See [desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover) and [streaming setup](../../packages/gis/qgis-studio/README.md#desktop-streaming).

## Produce and check maps

- [`gis-map-styling`](../../packages/gis/map-styling/README.md) applies vector and raster styles and checks QML/SLD documents. [`gis-map-layout`](../../packages/gis/map-layout/README.md) arranges frames, insets and legends, and exchanges QPT templates.
- [`gis-map-labeling`](../../packages/gis/map-labeling/README.md) uses QGIS placement for collision avoidance, curved labels and CJK text with halos. [`gis-map-atlas`](../../packages/gis/map-atlas/README.md) builds coverage-driven pages and index maps, with high-resolution raster, vector PDF/SVG and GeoPDF exports as configured.
- [`map-production`](../../packages/gis/map-production/README.md) combines the styling, labeling, layout and atlas steps and can apply a verified click-back selection. [`map-compliance`](../../packages/gis/map-compliance/README.md) checks pinned rule packs and always reports `legalStatus: UNKNOWN`. A rule match records a check result. Legal publication requires separate review.
