---
description: "Set up the GIS workbench, check your first files, review a map, and recover from damaged inputs or a stale approval."
---

# GIS quick start, onboarding and creation mode

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

Use the GIS workbench to inspect inputs, reproject vector data, review maps, and approve workflows before producing deliverables.

**Contents**

- [Prerequisites and packs](#choose-and-verify-packs)
- [Installation and initial setup](#set-up-the-workbench)
- [Data inspection and reprojection](#ask-the-ai-directly)
- [Map selections and image review](#review-map-inputs)
- [Workflow approval and output verification](#use-the-workbench-and-review-approvals)
- [Extensions and data assets](#manage-extensions-and-assets)
- [Troubleshooting](#recover-from-common-errors)
- [Known limitations](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## Prerequisites and packs

Use Node.js 24.9 or later and Python 3.13 or later with SQLite. On Linux, use Native with Bubblewrap and the required GIS libraries, or OCI with a working container engine and the required Linux images. On Windows and macOS, use OCI. [Release installation](../../scripts/gis-pack/README.md) · [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

<a id="activate-domain-tools"></a>

### Select a signed pack

| Task | Signed pack archive | Data and environment |
| --- | --- | --- |
| Inspect inputs, reproject data, or review a selection | `gis-pack-foundation.dspack` | For the New York recovery example, stage NYC Open Data parcels and Hudson-area elevation data in NAD83 / UTM zone 18N (`EPSG:26918`). Keep a verified parcel original and a complete terrain backup. |
| Produce a starter parcel map | `gis-pack-scenario-parcel-map.dspack`, which references the vector-data and cartography packs | The synthetic starter supplies entrance points, flood polygons, and a digital elevation model (DEM) in `EPSG:32654`. Use a working PyQGIS/GDAL renderer with Chinese font coverage and prepare a rendered image for review. |
| Attach a map or table feature | `gis-pack-foundation.dspack` with vector preview enabled | Stage OpenStreetMap settlements from Dujiangyan through Yingxiu to Wenchuan as a GeoPackage in `EPSG:32648`. |

[Starter data and map inputs](../../packages/gis/map-production/README.md) · [Sichuan and New York vector analysis](vector-analytics.md)

<a id="set-up-the-workbench"></a>

## Installation and initial setup

Install the signed release with the trusted launcher obtained separately. Complete the four-step setup wizard.

1. In **Policy and budget** (策略与预算), enter the installed version directory, model ID `deepseek-flash`, model rates, and optional shared usage cap.
2. In **Model credential** (模型凭据), use the system credential store. Save and run the offline check. The separate connection probe sends a billable request.
3. In **Workspace** (工作区), create an instance and select its runtime. Open the session in the instance workspace or a visible subdirectory and keep inputs and outputs within that workspace.
4. In **Scenario preset** (场景预设), select the packs. Resolve required failures in **Environment check** (环境体检) and rerun it. Select **Save and verify signature** (保存并验签), then **Start workbench** (启动工作台). [Host policy](../../packages/gis/launcher-core/README.md#host-policy)

**Expected result.** The Web workbench opens in the configured workspace with Flash selected.

![Configured Web workspace with Flash selected](../assets/showcase/workspace.png)

<a id="ask-the-ai-directly"></a>

## Data inspection and reprojection

1. Place the entrance points, flood polygons, and DEM in the workspace. Keep the source files and outputs in separate locations.
2. Inspect each file's coordinate reference system (CRS). For read-only diagnosis, ask the assistant to inspect first and defer writes. Confirm ambiguous CRS declarations with the data provider before converting. If one input fails, report the failure and continue with independent checks.
3. Send a request like the following. Review any required approval before the conversion runs. [Workflow approval](#use-the-workbench-and-review-approvals)
4. Reopen the output files in an independent reader. Check CRS, feature counts, geometry validity, and populated key fields, including Chinese attribute values.

> Check the CRS of the entrances, flood polygons, and DEM. Save separate `EPSG:4326` copies of the two vector layers and report their paths.

**Expected result.** With the starter data, the two `EPSG:4326` copies contain three valid entrance points and one valid flood polygon. Their Chinese attributes are preserved.

<a id="review-map-inputs"></a>

## Map selections and image review

1. Select a feature in the map preview or its row in the attribute table. Click **Attach selection** (添加选择到对话) and confirm the attachment name in the draft before sending.
2. Ask the assistant to identify the selected record. For the Yingxiu example, expect the reply to identify Yingxiu as a town.
3. Open the rendered map, attach the image to a message, and request a visual review. Check the response against what is visible in the image.

> Review this preview for legible entrance names, missing glyphs, and overlaps. Check the title, legend, and colors at the intended display size.

**Expected result.** The response refers to the attached image. In the starter preview, check for missing glyphs near the scale bar and footer and an entrance label crossing the orange flood boundary.

![Review of the attached starter map](../assets/manual/map-vision-review.png)

![Selected map feature and the response about the attached record](../assets/manual/map-feature-selection.png)

<a id="use-the-workbench-and-review-approvals"></a>

## Workflow approval and output verification

### Review the approval card

1. Check the four digests for workflow steps, inputs and parameters, pinned assets, and resource budget. Check the run revision and execution lease generation.
2. Choose **Allow** for the reviewed run or **Reject** to stop it. After a rejection, request a new confirmation when ready and review the card again before allowing it. [Workflow approvals](workflows.md)
3. Read the result card for status, input and output paths, CRS, skipped checks, and errors. In the Simplified Chinese interface, expand **原始参数与输出** to inspect the raw parameters and output.

**Expected result.** A rejected entrance conversion stays awaiting approval and writes no output. A fresh approval lets the conversion run and produce a GeoPackage you can reopen.

<a id="execute-and-deliver"></a>

### Verify the deliverables

1. Reopen the GeoPackages in a GIS reader. Compare feature counts, CRS, geometry, and key attributes with the sources.
2. Inspect the map at its intended print or display size. Check the title, legend, fonts, and clipping.
3. For a delivery ZIP, open the included files and compare their hashes with the included manifest. [Delivery formats and receipts](../../packages/gis/delivery-export/README.md)

**Expected result.** The delivered files open independently and match the reviewed data and manifest.

<a id="manage-extensions-and-assets"></a>

## Extensions and data assets

<a id="approve-and-activate-extensions"></a>

### Author, approve, and manage a local extension

1. Use a separate trusted developer release for `gis-pack-geoai-dev.dspack` and authorize the pack at verification and again at startup. The host provisions an instance-isolated `0700` key directory with a single `0600` Ed25519 private key, separate public key, snapshot store, and revocation log, and shares that trusted configuration across plugin activation, custom readers, and optional QGIS Processing. See the compatibility restriction under [Known limitations](#boundaries-and-advanced-tips).
2. Ask the assistant to author a Python operator, custom codec, or QGIS script or model (`gis_extension_author`). The host audits and runs an offline trial in an isolated worker, allows at most one same-turn self-repair for recoverable schema or runtime errors, and stops immediately on cleanup, trust, revocation, security, or truncated audit findings.
3. Review the bound single-use approval card (`Allow once`), which ties the host OS reviewer identity, session, turn, call, and candidate digest. After confirmation, the host rechecks authorization and digests, signs the snapshot locally, and mounts it.
4. Start a fresh session on the same instance to verify clean discovery and execution (`gis_discover_capabilities` and `gis_extension_run_operator`) without injecting snapshot hints, then reopen the generated file independently. Use `gis_extension_manage` (`status`, `setEnabled`, `rollback`, `revoke` with `expectedSnapshotId`) to inspect or retire the snapshot under the active-selection lock. [Extension review and activation](../../packages/gis/agent-plugin-creation/README.md)

> Find the local GIS extension that was just installed in the workbench and run it on `data/sichuan-stations.csv`. Save the summary JSON to a new output directory and report the counts by station kind.

**Expected result.** The newly mounted snapshot is discovered automatically in a fresh session and produces verified output (843 Sichuan stations across five kinds in the live example). After lock-scoped revocation, any further execution attempt returns `EXTENSION_REVOKED` and writes no files.

![Local Python GIS extension trial pass, publication status, and snapshot hashes](../assets/manual/extension-creation-publish.png)

<a id="pin-hot-plug-assets"></a>

### Pin approved data assets

Pin approved styles and rule data to an asset snapshot so a later run can use the same versions. Review executable extensions separately. [Pin an asset snapshot](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| GeoTIFF fails to open | The file may be truncated. | Try opening it read-only. Obtain the complete backup from the data provider and reopen it. |
| Parcels appear in the wrong place | The declared CRS may disagree with the stored coordinates. In the New York example, the file declares longitude and latitude but stores metre coordinates near X 580,000 and Y 4,510,000. | Inspect the declared CRS in read-only mode. Obtain the original files and confirm their CRS with the provider before reprojecting. |
| Run stays awaiting approval after rejection | The operator rejected the run. | Request a fresh confirmation, review it, then select **Allow** to queue the run. Check that it was queued and wait for the result. |
| Approval no longer matches the run | An input changed. Even a one-pixel DEM edit can invalidate an approval. | Refresh the run and review the new digests before approving. The next run recomputes affected work and reuses unchanged results. |
| Attached selection has expired | The draft contains an expired map or table selection. | Remove it, reselect the feature, and attach it to a new message. [Selection recovery](vector-analytics.md#recover-from-common-errors) |
| Readiness is stale or unknown | The environment has no up-to-date readiness result. | Run **Environment check** in the launcher. |
| `EXTENSION_REVOKED` or extension store missing | The snapshot was revoked under the active-selection lock, or the configured extension store directory is unavailable (`unknown`). | Confirm revocation or restore the extension store directory; a missing store root never triggers creation mode. Review and approve a replacement snapshot before running again. |
| Pack runtime mismatch before signing | Staged `.dspack` archives differ from the current built `lib/` files. | Run the release signing tool with `--check-runtime` (pure-data check; executes no unsigned code) and re-stage the flagged package files before signing. |
| Heavy raster waits or fails admission | Available memory is below the requirement, or an exclusive lease is held. | Check the [memory and concurrency requirements](#boundaries-and-advanced-tips) and wait for the active lease to clear. |

### Recover the New York terrain and parcels

1. Diagnose `terrain.tif` and `parcels.gpkg` without writing files. Check whether the TIFF opens and whether the parcel coordinates agree with the declared CRS.
2. Obtain `backup.tif` and `original.gpkg`. Confirm both are `EPSG:26918` with the data provider.
3. Reproject the verified parcel original, then open both the terrain backup and the new parcel output in GDAL/OGR. Retain the verified source files.

> Check the CRS of `backup.tif` and `original.gpkg`, then save the parcels in `EPSG:4326` as `runs/parcels_wgs84.gpkg`. Report the raster dimensions and parcel count.

**Expected result.** The terrain backup has 241 columns and 244 rows. The output GeoPackage has 799 reprojected parcels with all attributes preserved.

![Terrain and parcel recovery beside the corrected map](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## Known limitations

- **Skill availability.** Across all 20 packs, the union of model-visible skills includes 13 of the 27 catalogued skills. The remainder includes operator-only skills such as `gis-environment-diagnosis`, deferred skills, and skills restricted by policy.
- **Heavy rasters.** Reserve 6 GiB for the worker and another 1 GiB of free RAM. Admission refuses to start the heavy worker below that threshold. The exclusive lease blocks concurrent work.
- **Developer pack.** `gis-pack-geoai-dev.dspack` is incompatible with `gis-pack-workbench-all.dspack`, even with developer authorization.
- **Remote sensing and cloud access.** Fifteen deferred remote-sensing domains have no execution or independent readback evidence. Google Earth Engine and OGC Processes/WPS are the two catalogued cloud connectors. Both are outside the local bundle, require separate authorization and a configured service, and have no verified execution in the flagship configuration. Microsoft Planetary Computer has no catalog entry. Use local imagery when the authorization covers local processing only. [Imagery and change analysis](geoai.md)
