---
description: "Set up the GIS workbench, check your first files, review a map, and recover from damaged inputs or a stale approval."
---

# GIS quick start, onboarding and creation mode

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Open a workbench, check whether your files line up, and ask the assistant to save usable copies. This guide shows how to send a selected map feature or a rendered image into chat, decide whether to allow a run, and recover when a file will not open.

**Contents**

- [What this guide helps you do](#what-problems-it-solves)
- [Which packs to install and what data to prepare](#choose-and-verify-packs)
- [What to tell the assistant directly](#ask-the-ai-directly)
- [How to read cards, review approvals, and verify outputs](#use-the-workbench-and-review-approvals)
- [How to recover in plain language](#recover-from-common-errors)
- [Boundaries and advanced tips](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## ② Which packs to install and what data to prepare

Install the signed release with the separately obtained trusted launcher. Use Node.js 24.9 or later and Python 3.13 or later with SQLite. On Linux, choose Native with Bubblewrap and the required GIS libraries, or OCI with a ready container engine and the required Linux images. On Windows and macOS, choose OCI. [Release installation](../../scripts/gis-pack/README.md) · [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

### Complete the four-step wizard

1. In **Policy and budget** (策略与预算), enter the installed version directory, model ID `deepseek-flash`, model rates and optional shared usage cap.
2. In **Model credential** (模型凭据), use the system credential store. Save and run the offline check. The separate connection probe sends a billable request.
3. In **Workspace** (工作区), create an instance and select its runtime. Use the instance workspace or a visible subdirectory for your session and keep inputs and outputs under that workspace.
4. In **Scenario preset** (场景预设), choose the packs for your task. Under **Environment check** (环境体检), fix required failures and recheck. Choose **Save and verify signature** (保存并验签), then **Start workbench** (启动工作台). [Host policy](../../packages/gis/launcher-core/README.md#host-policy)

<a id="activate-domain-tools"></a>

### Choose a pack for the job

| Task | Signed pack archive | Data to prepare |
| --- | --- | --- |
| Check inputs, convert coordinates, or review an attached selection | `gis-pack-foundation.dspack` | For the public-data recovery example, use New York City Open Data parcels and the staged Hudson-area elevation data in NAD83 / UTM zone 18N (`EPSG:26918`). Keep a verified original parcel file and a complete terrain backup. |
| Try the first parcel map | `gis-pack-scenario-parcel-map.dspack`, which includes the vector-data and cartography compositions by reference | The synthetic parcel-map starter supplies entrance points, flood polygons and a DEM in `EPSG:32654`. Use a working PyQGIS/GDAL rendering environment with Chinese font coverage and have a rendered preview ready for the visual review. |
| Attach a real feature from a map or table | `gis-pack-foundation.dspack` with the vector preview enabled | Use OpenStreetMap settlements along the Sichuan Minjiang corridor around Dujiangyan, Yingxiu and Wenchuan, staged as a GeoPackage in `EPSG:32648`. |

[Starter data and map inputs](../../packages/gis/map-production/README.md) · [Sichuan and New York vector tasks](vector-analytics.md)

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

These examples are English translations of requests sent in real V12 conversations with `deepseek-flash`. The Chinese guide gives the original wording. Start with a data check, then attach the actual preview image when you ask about the layout.

![Configured Web workspace with Flash selected before the first request](../assets/showcase/workspace.png)

**Check the starter files and keep the originals**

> Please look at the entrance points, flood extent, and terrain map in the data folder and tell me which coordinates each uses. Convert the first two datasets to longitude and latitude and save a separate copy of each. Keep the originals and the Chinese fields. Just confirm that the new files open, their geometries are valid, and the main fields have values. If a check fails, briefly explain it and keep going with the other work. Tell me the results and where you saved them in a few sentences.

**Ask about the image you attached**

> I've attached a preview made from the data we just used. Please look at the image and tell me whether the shapes and entrance names are easy to make out. Does the title, legend, or color scheme need any adjustments? Mention two or three details you could only tell from seeing the image.

![Live Flash reply commenting on the starter map attached by the operator](../assets/manual/map-vision-review.png)

The operator supplied the rendered map. Flash spotted missing glyphs around the scale and footer and saw an entrance label crossing the orange flood boundary. Use the same attachment approach with a selection from a map or table.

![A selected feature in the map preview beside the live reply](../assets/manual/map-feature-selection.png)

The replay below shows the real New York recovery exchange. The two requests and the readback are in [step ⑤](#recover-from-common-errors).

![Replay of the real terrain and parcel recovery conversation beside the corrected map](../assets/manual/recovery.png)

<a id="use-the-workbench-and-review-approvals"></a>

## ④ How to read cards, review approvals, and verify outputs

**Read the result card.** Start with its status, input and output paths, coordinate reference system (CRS), and any skipped checks or errors. In Simplified Chinese, expand **原始参数与输出** if the summary leaves a question about the inputs or result. In the starter run, independent readback found three entrance points and one flood polygon in the separate `EPSG:4326` copies. Their geometries were valid and their Chinese values were preserved.

**Send the intended selection.** Pick a feature on the map or in its attribute table, then click **Attach selection** (添加选择到对话). Check the attached name before sending the draft. The verified follow-up used the newly attached Yingxiu record and identified it as a town.

**Decide on the approval card.** Review four fingerprints: the workflow steps, the inputs and parameters, the pinned assets, and the resource budget. Check the displayed revision and execution lease generation too. Choose **Allow** only for the run you reviewed, or **Reject** to stop it. In the verified entrance conversion, rejection left the run awaiting approval with no output. A fresh approval let it run, and the resulting GeoPackage opened on readback. [Workflow approvals](workflows.md)

<a id="execute-and-deliver"></a>

**Open the deliverables separately.** Open the new GeoPackages in a GIS reader and compare feature counts, CRS, geometry and key attributes with the source. Open any map at its intended print or display size and check the title, legend, font and clipping. For a delivery ZIP, open the included files and check their hashes against the included manifest. [Delivery formats and receipts](../../packages/gis/delivery-export/README.md)

<a id="recover-from-common-errors"></a>

## ⑤ How to recover in plain language

**A GeoTIFF will not open and the parcels appear in the wrong place.** Start with read-only diagnosis. In the test, the terrain file was truncated, and the parcel file declared longitude and latitude while holding metre coordinates. The operator obtained the complete backup and the parcel original from the data provider.

> The New York terrain map terrain.tif won't open. The parcels in parcels.gpkg also appear in the wrong place. In the layer properties I see an X coordinate around 580,000 and a Y coordinate around 4,510,000. Please try opening the terrain file and check which coordinate system the parcels declare. Given those numbers, tell me in three sentences what may be wrong and which originals I should look for. Check them read-only, don't create files, and don't guess the correct coordinate system.

> I got the complete terrain backup backup.tif and the original parcel file original.gpkg. The survey provider says both use North American zone 18 North, code 26918. Please verify that, use those two files, and convert the original parcels to ordinary longitude and latitude in a separate GeoPackage. Tell me briefly how many rows and columns the terrain has, how many parcels there are, how you corrected them, and where you saved the result.

An independent GDAL/OGR readback confirmed a 241-column by 244-row backup and 799 reprojected parcels in `runs/parcels_wgs84.gpkg`, with every attribute preserved. Retain the verified originals so you can trace the correction.

**You rejected the run and are ready to review it again.** Ask for a new confirmation and review it before allowing the run.

> I clicked Reject just now. Please show me the confirmation card again for that entrance point conversion and I'll click it myself. Once I click Allow, please queue it right away. Tell me when it's scheduled and I'll wait for the result.

If the input changed, refresh the run and check the new fingerprints before approving it. In a separate host test, changing one DEM pixel invalidated the old approval. After fresh approval, the run recomputed the affected work and reused the unchanged result.

**The selection expired.** Remove the old attachment, select the feature again in the map or table, and attach it to a new message. The actual recovery request is in the [vector guide](vector-analytics.md#recover-from-common-errors).

<a id="boundaries-and-advanced-tips"></a>

## ⑥ Boundaries and advanced tips

**Skill availability.** Across all 20 packs, the union of model-visible skills contains **13 of the 27 catalogued skills**. The rest include operator-only skills such as `gis-environment-diagnosis` and skills that are deferred or restricted by policy. Run **Environment check** yourself when readiness is stale or unknown.

**Large rasters.** A heavy raster run requires 6 GiB for the worker plus 1 GiB free headroom and runs exclusively. In the host test, admission refused to start the large worker below that threshold and blocked concurrent work while an exclusive lease was held.

<a id="approve-and-activate-extensions"></a>

**Development and extensions.** `gis-pack-geoai-dev.dspack` requires a separate trusted developer release and explicit authorization at both verification and start. It cannot be combined with `gis-pack-workbench-all.dspack`. For a signed extension, review the host's offline trial, approve the exact snapshot and review the resulting workflow again if it is inserted into a draft. [Extension review and activation](../../packages/gis/agent-plugin-creation/README.md)

<a id="pin-hot-plug-assets"></a>

**Keep data assets repeatable.** Pin approved styles or rule data with an asset snapshot. Review executable extensions separately. [Pin an asset snapshot](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot)

**Remote sensing and cloud access.** The V12 remote-sensing record lists 15 deferred domains with zero executions or independent readbacks. The two catalogued cloud connectors, Google Earth Engine and OGC Processes/WPS, require separate authorization and a configured service. Neither executed in the flagship test. Microsoft Planetary Computer has no catalog entry. Work with local imagery when only local processing is authorized. [Imagery and change analysis](geoai.md)
