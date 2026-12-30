---
description: "Authenticated, bounded read-only GIS thumbnails in the native Sidebar."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-data-preview

English | [中文](README.zh.md)

## Summary

Both GIS profiles preview PNG, JPEG, GeoPackage, GeoJSON, FlatGeobuf and GeoTIFF in the Session Sidebar. Pan, zoom, toggle layers, inspect attributes and compare small GeoPackages with matching declared CRS.

Above-map vector controls include layer controls that wrap in narrow panes. Attribute tables show horizontal scroll cues.

Both comparison panes, raster histograms and QGIS status badges follow the theme. Layers keep their data palette. [Map styling details](../../../docs/gis/visualization-studio.md#map-selection-and-visual-review)

Review 2D, 3D or QGIS selections and draft prompts from suggested questions. Suggested questions use the selected vector layer’s source CRS, including when the map reprojects that layer for comparison. Choose **Attach selection** to add a selection and see when it expires. Switching datasets or vector layers clears FID focus.

## Table of Contents

- [Configuration](#configuration)
- [Implementation](#implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Configuration

Composite receipt attribution covers GeoPackage and TIFF output. Open the standalone atlas directly in an offline browser.

Add `@deepseek-ai/dsh-gis-data-preview` to a Web profile’s bundle list. Its patch mounts the existing Typert provider and the native right-sidebar client. Both shipped GIS profiles include this bundle. Set `GIS_BACKEND_PYTHON` to an absolute Python executable with Pillow, NumPy and GDAL/OGR available in isolated mode (`-I`). Set `GIS_WORKSPACE_ROOT` to an absolute, canonical root for permitted Session workspaces. The defaults are `/usr/bin/python3` and the launch directory.

Set `selectionPolicy.maxDetailFeatures` to 1–32 features per detail page (default 8) and `selectionPolicy.maxDetailAttributes` to 1–24 attributes per feature (default 6).

Preview shows English or Chinese guidance for recognized failures. `RESOURCE_BUSY` directs you to active leases. Errors such as `RUNTIME_FAILED`, `OCI_ENGINE_MISSING` and `PROCESS_FAILED` direct the administrator to check configuration or logs. For `CLEANUP_FAILED` or `OUTCOME_UNKNOWN`, confirm cleanup and lease state before trying again.

## Implementation

For large vector selections, the Host attaches a summary. Choose **Attach details from feature** in the same preview to add each subsequent page to a draft with a fresh receipt. The GIS context bridge applies its `selectionTurnBytes` limit to both individual attachments and the combined turn. If a selection expires, remove the expired attachment from the draft and choose **Clear and select again** in the preview. The Host rechecks file hashes and workspace revisions on send. The 3D viewer reports local coordinates in metres to three decimal places.

For a 3D preview, the Host checks the Session’s live Agent and workspace before and after reading the file. It queries the Agent’s active viewer mount first, then its retained preset. A changed grant blocks delivery.

After rendering in [QGIS Studio](../qgis-studio/README.md), open the same Session’s `.qgz` or `.qgs` to view the current map and its last pick. The Sidebar uses `verifiedQgisPick` to check the sandbox window, load credentials, frame sequence, revision, visible layer and data digest. Choose **Attach selection** to add the hit to the draft. The Host checks the project and feature IDs at issuance and submission. Render and pick again after project or data changes.

Use the layer picker to change the color ramp, classification and opacity. For vector layers, apply or clear a subset expression and check the matching feature count. Toggle features in the sortable attribute table or click or drag on the map to replace the active visible vector layer’s selection. The table can show selected features only. The Host checks the project path and displayed frame before dispatching a command and redraws the current extent after a successful edit or selection. Style and filter changes apply in Studio before saving the project.

The Session owner can open and switch approved workspace projects from the project picker. The header shows the active revision and unsaved changes. Use **Save project** to publish the current edits. Expand **Print layouts** to inspect a layout, adjust its items and refresh the preview. When Studio finds a draft after an interruption, the banner shows its revision, update time and edit count. A draft that matches the saved project can be recovered or discarded. A draft from an older saved version can be discarded.

Desktop and input requests require a direct call from the authenticated owner page. The Host checks the workspace against the deployment root and asks Studio to verify the live Session and caller before forwarding the request.

The desktop companion stays hidden until the Session has an isolated desktop, controller activity or an emergency stop. If a status check then loses contact with Studio, the companion reports the failure and removes approval controls. Emergency Stop can still target the last confirmed desktop generation. A denied request or stale lease clears that target.

When a newly opened project has no rendered canvas or layout frame in the project CRS, Studio uses the saved canvas extent or the full layer extent. Use **Set map extent** to render another range.

`gisDataPreview.preview` accepts an authenticated `workspaceFileScope` lookup rather than a client-supplied root. Both deployment and Session roots constrain reads. The host checks for symlinks from the volume root and compares the full device and file identifiers of the path and open handle. Windows uses the sandbox’s 2 GiB memory limit for preview containers. A bounded in-memory read produces a separate mode-0600 snapshot in a private temporary directory. The snapshot is removed after success, refusal, cancellation or renderer failure. GeoPackage transaction sidecars cause refusal.

Static thumbnail input is limited to 16 MiB, images to 16 million pixels, GeoTIFF to the GTiff driver and 1–32 bands, GeoPackages to 8 layers, 2000 features and 40000 vertices. Multi-layer data requires matching known CRSs. Rendering has a 10-second deadline, a 1-MiB stdout cap, an 8-KiB stderr cap and a 512-KiB output PNG cap; thumbnails fit 960 × 640. Thumbnail and dataset requests share four active worker slots and 64 queue slots per service. A full queue rejects new requests with `QUEUE_LIMIT`. Tab navigation cancels obsolete requests and suppresses stale results.

The dataset view streams a private snapshot of up to 32 MiB for GeoJSON and 256 MiB for GeoPackage, FlatGeobuf and GeoTIFF. It lists up to 64 layers and shows the selected layer’s CRS and available total feature count. The map displays the last completed sample and its extent while a newer request loads. Attributes follow source order across the whole layer, in pages of 25 records with up to 24 fields and a last page offset of 20,000. GeoTIFF band selection shows a nearest-neighbor grayscale sample and its valid range. Changing a layer, extent, page or band cancels the superseded request.

GeoTIFF metadata includes source bounds computed from all four transformed corners when a geotransform is available.

Static thumbnails show the actual source byte hash and Session identity. PNG and JPEG show these facts in the evidence details. A call identity and recorded QC are displayed only when persisted successful Tool call/result pairs match the Session, call, tool, absolute path and current hash. Missing, oversized, failed or mismatched records remain unverified. QC is displayed as recorded data, never recomputed or endorsed by preview.

The Host checks the QGIS revision, layer digest and feature identity again after hashing the project. If either read reports drift, click-back issues no attachment. Render the current project and pick the feature again.

## Dev Note

Generate descriptors with `node_modules/.bin/tsx scripts/generate-typert.ts`, compile both package face projects using `tsc -b`, and run the package `tsdown` configuration. Focused Python tests invoke real Pillow/GDAL fixtures and TypeScript checks; use the deployment Python executable with `-m pytest packages/gis/data-preview/tests/test_preview.py`. Native-provider checks exercise process completion, cancellation, deadline and output loss. Browser verification uses the shipped `apps/web/tests/scaffold.ts` against built Host and Web artifacts.

Preview attribution requires an audited producer with a preview grant, one ordered Session call/result pair and a matching file SHA-256. Relative paths resolve under the original Session directory.

## Model Experience

### Read-only preview

#### What the model sees

None. Preview registers no `Tool`, prompt or Session event and sends no thumbnails to the model.

#### Token effect

None. Preview does not modify model requests.

#### KV Cache effect

None. Preview does not modify model request prefixes.

## Known Limitations and Deferred Work

- Thumbnails are exploratory displays, not scientific validation. Geometry is drawn in its existing coordinate system without reprojection or alignment claims. Raster display uses nearest-neighbor first-band real numeric samples, excluding nonfinite, NoData and GDAL-masked values. The sampled finite valid range maps to grayscale; invalid pixels are transparent and constant valid values use mid-gray. DTO and UI report band count, CRS, resolution, NoData, mask type, sampled range and EXPLORATORY_ONLY status. This range is not full-dataset statistics; the thumbnail is not RGB true color or certified classification. Unsupported or oversized data is refused. Source matching recognizes the archived vector buffer/reproject/clip and spatial intersection-count result formats; other formats remain unverified.

- The descriptor check requires Linux `/proc`; Windows is unverified. Decoder isolation, private snapshots and deadlines limit exposure but do not constitute an operating-system sandbox for hostile native decoder vulnerabilities. Large Session logs above 4 MiB or 10000 events do not supply source identity. The interactive map uses source geometry and supports viewport sampling. Basemaps, export, editing and analysis are outside the plugin’s scope.

<a id="dev-note"></a>
