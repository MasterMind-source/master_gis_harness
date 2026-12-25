---
description: "Set up the GIS workbench, select integrated packs, run spatial preflight and approvals, and manage local extensions in Creation Mode."
---

# GIS Quick Start, Onboarding and Creation Mode

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

This manual covers **Pillar 1 (Spatial Agent Loop & Task Planning)**: installing signed integrated packs, running spatial preflight and approvals, attaching map selections, and authoring or revoking local extensions in Creation Mode.

**Contents**

- [Prerequisites and integrated packs](#choose-and-verify-packs)
- [Installation and four-step setup](#set-up-the-workbench)
- [Data preflight and reprojection](#ask-the-ai-directly)
- [Map selections and image review](#review-map-inputs)
- [Workflow approval and output verification](#use-the-workbench-and-review-approvals)
- [Creation Mode and asset pinning](#manage-extensions-and-assets)
- [Troubleshooting and recovery](#recover-from-common-errors)
- [Runtime boundaries](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## Prerequisites and integrated packs

Use Node.js 24.9+ and Python 3.13+ with SQLite. On Linux, run Native with Bubblewrap and local GIS libraries, or OCI with a container engine and required Linux images. On Windows and macOS, use OCI. [Release installation](../../scripts/gis-pack/README.md) · [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

<a id="activate-domain-tools"></a>

### Pack selection

| Task | Signed integrated pack | Data and environment |
| --- | --- | --- |
| Preflight, reprojection, or selection review | `gis-pack-foundation.dspack` | For the New York recovery example, stage NYC Open Data parcels and Hudson elevation data in NAD83 / UTM zone 18N (`EPSG:26918`), keeping verified originals and backups separate. |
| Starter parcel map | `gis-pack-scenario-parcel-map.dspack` (references vector-data and cartography packs) | Starter sample supplies entrance points, flood polygons, and a DEM in `EPSG:32654`; requires a PyQGIS/GDAL renderer with Chinese font coverage. |
| Map or table selection attachment | `gis-pack-foundation.dspack` with vector preview enabled | Stage OpenStreetMap settlements from Dujiangyan through Yingxiu to Wenchuan as a GeoPackage in `EPSG:32648`. |
| Local extension authoring (Creation Mode) | `gis-pack-geoai-dev.dspack` (separate authorized instance) | Provisioned with instance-isolated Ed25519 signing keys; cannot be combined with `gis-pack-workbench-all.dspack`. |

[Starter data and map inputs](../../packages/gis/map-production/README.md) · [Vector analysis manual](vector-analytics.md)

<a id="set-up-the-workbench"></a>

## Installation and four-step setup

Install the signed release through the separately obtained GIS Launcher and complete the four-step wizard:

1. **Policy and budget (策略与预算).** Set the installed release directory, model ID `deepseek-flash`, rate table, and optional shared spending cap.
2. **Model credential (模型凭据).** Save credentials in the system credential store and run the offline check (the separate connection probe sends a billable request).
3. **Workspace (工作区).** Create an instance workspace and select Native or OCI runtime; keep inputs and outputs inside that workspace.
4. **Scenario preset (场景预设).** Select integrated packs, clear required failures in **Environment check (环境体检)**, click **Save and verify signature (保存并验签)**, then **Start workbench (启动工作台)**. [Host policy](../../packages/gis/launcher-core/README.md#host-policy)

**Expected result.** The Web workbench opens on the instance workspace with Flash selected.

![Configured Web workspace with Flash selected](../assets/showcase/workspace.png)

<a id="ask-the-ai-directly"></a>

## Data preflight and reprojection

1. Place source layers in the workspace and keep source files separate from output folders.
2. Run read-only CRS and geometry preflight first; confirm ambiguous CRS declarations with the data provider before writing.
3. Send the conversion request and review any approval card before execution. [Workflow approval](#use-the-workbench-and-review-approvals)
4. Reopen outputs in an independent reader to confirm CRS, feature counts, geometry validity, and UTF-8 attributes.

> Check the CRS of the entrances, flood polygons, and DEM. Save separate `EPSG:4326` copies of the two vector layers and report their paths.

**Expected result.** Both `EPSG:4326` outputs open independently with three valid entrance points, one valid flood polygon, and preserved Chinese attributes.

<a id="review-map-inputs"></a>

## Map selections and image review

1. Pick a feature on the map preview or attribute table, click **Attach selection (添加选择到对话)**, and verify the attachment label before sending.
2. Ask the assistant to inspect the selected record (for Yingxiu, verify the reply identifies Yingxiu as a town).
3. Attach a rendered map PNG to request visual legibility and layout review, then cross-check the reply against the rendered image.

> Review this preview for legible entrance names, missing glyphs, and overlaps. Check the title, legend, and colors at the intended display size.

**Expected result.** Visual review flags missing glyphs near the scale bar/footer and any label crossing the flood polygon boundary.

![Review of the attached starter map](../assets/manual/map-vision-review.png)

![Selected map feature and the response about the attached record](../assets/manual/map-feature-selection.png)

<a id="use-the-workbench-and-review-approvals"></a>

## Workflow approval and output verification

### Approval card review

1. Verify the four digests (workflow graph, inputs/parameters, pinned assets, resource budget) plus the run revision and execution lease generation.
2. Select **Allow** to proceed or **Reject** to halt; after rejection, request a fresh card before allowing. [Workflow manual](workflows.md)
3. Inspect the result card for status, paths, CRS, skipped checks, and errors (expand **原始参数与输出** in Simplified Chinese UI for raw payloads).

**Expected result.** Rejected runs write no output; freshly approved runs produce reopenable outputs matching the reviewed scope.

<a id="execute-and-deliver"></a>

### Deliverable checks

1. Reopen GeoPackages independently to verify feature counts, CRS, geometry validity, and key attributes.
2. Check rendered maps at target display/print scale for title, legend, font coverage, and clipping.
3. For delivery ZIPs, match file digests against the included manifest. [Delivery formats](../../packages/gis/delivery-export/README.md)

**Expected result.** Deliverables open cleanly in third-party GIS readers and match the manifest digests.

<a id="manage-extensions-and-assets"></a>

## Creation Mode and asset pinning

<a id="approve-and-activate-extensions"></a>

### Local extension lifecycle

1. **Isolated developer instance.** Stage a trusted developer release with `gis-pack-geoai-dev.dspack` and authorize verification and startup separately. The host provisions an instance-isolated `0700` key directory containing one `0600` Ed25519 private key, separate public key, snapshot store, and revocation log, and shares that configuration across plugin activation, custom codecs, and optional QGIS Processing.
2. **Authoring and offline trial.** Request a Python operator, custom codec, or QGIS script/model (`gis_extension_author`). The host runs static audit and an isolated offline trial, permits at most one same-turn self-repair for recoverable errors, and stops immediately on cleanup, trust, revocation, security, or truncated audit findings.
3. **Single-use approval and signing.** Confirm the bound approval card (`Allow once`), tying host OS reviewer identity, session, turn, call, and candidate digest. The host rechecks authorization and digests, signs locally, and mounts the active snapshot.
4. **Cross-session discovery and revocation.** In a fresh session on the same instance—without injecting snapshot hints—discover and run the extension (`gis_discover_capabilities` and `gis_extension_run_operator`) and verify the output independently. Use `gis_extension_manage` (`status`, `setEnabled`, `rollback`, `revoke` with `expectedSnapshotId`) under the active-selection lock. [Extension architecture](../../packages/gis/agent-plugin-creation/README.md)

> Find the local GIS extension that was just installed in the workbench and run it on `data/sichuan-stations.csv`. Save the summary JSON to a new output directory and report the counts by station kind.

**Expected result.** The mounted snapshot is auto-discovered in the new session and matches independent OGR counts (843 Sichuan stations across five kinds). Post-revoke calls return `EXTENSION_REVOKED` and write no files.

![Local Python GIS extension trial pass, publication status, and snapshot hashes](../assets/manual/extension-creation-publish.png)

<a id="pin-hot-plug-assets"></a>

### Data asset pinning

Pin approved styles and rule data to an immutable asset snapshot so later runs reuse identical versions; review executable extensions separately. [Pin an asset snapshot](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## Troubleshooting and recovery

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| GeoTIFF fails to open | Truncated or damaged raster file. | Inspect read-only, obtain a verified backup from the data provider, and reopen. |
| Parcels misaligned with basemap | Declared CRS disagrees with stored coordinates (e.g., degrees declared for metre coordinates near X 580,000 / Y 4,510,000). | Inspect read-only, confirm the true CRS with the provider, and reproject from the verified original. |
| Run remains awaiting approval | Previous confirmation was rejected. | Request a fresh card, review digests, and select **Allow**. |
| Stale approval digest | Input file changed (even a single DEM pixel invalidates approval). | Refresh the run and approve the updated digests; unchanged steps reuse cached outputs. |
| Expired map/table selection | Draft references a timed-out selection. | Clear the attachment, reselect the feature, and attach again. [Selection recovery](vector-analytics.md#recover-from-common-errors) |
| Stale or unknown readiness | Missing current environment check. | Rerun **Environment check** in the Launcher. |
| `EXTENSION_REVOKED` or missing store root | Snapshot revoked under lock, or extension store directory unavailable (`unknown`). | Confirm revocation or restore the store root (a missing root never triggers Creation Mode); approve a replacement snapshot before rerunning. |
| Pack runtime mismatch before signing | Staged `.dspack` files diverge from built `lib/` files. | Run the signing script with `--check-runtime` (pure-data check, executes no unsigned code) and restage flagged files before signing. |
| Heavy raster refused admission | Available RAM below threshold or exclusive lease held. | Check [Runtime boundaries](#boundaries-and-advanced-tips) and wait for the active lease to clear. |

### New York terrain and parcel recovery

1. Inspect `terrain.tif` and `parcels.gpkg` read-only to identify truncation and CRS mismatch.
2. Restore `backup.tif` and `original.gpkg` and confirm both are `EPSG:26918`.
3. Reproject the verified parcel original to `EPSG:4326` and inspect both files independently in GDAL/OGR.

> Check the CRS of `backup.tif` and `original.gpkg`, then save the parcels in `EPSG:4326` as `runs/parcels_wgs84.gpkg`. Report the raster dimensions and parcel count.

**Expected result.** `backup.tif` reads 241 × 244; `runs/parcels_wgs84.gpkg` contains 799 reprojected parcels with all attributes intact.

![Terrain and parcel recovery beside the corrected map](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## Runtime boundaries

- **Model-visible skills.** Across all 20 integrated packs, 13 of 27 cataloged skills are model-visible; the rest are operator-only (such as `gis-environment-diagnosis`), deferred, or policy-restricted.
- **Heavy raster guard.** Heavy raster workers reserve 6 GiB plus 1 GiB free host RAM under an exclusive lease.
- **Developer pack exclusivity.** `gis-pack-geoai-dev.dspack` is mutually exclusive with `gis-pack-workbench-all.dspack`, even with developer authorization.
- **Deferred remote sensing and cloud connectors.** Fifteen deferred remote-sensing domains lack live readback evidence. Two cloud connectors (Google Earth Engine, OGC Processes/WPS) sit outside the 20 local integrated packs and require separate authorization and service setup. [GeoAI manual](geoai.md) · [Back to overview](../../README.md)
