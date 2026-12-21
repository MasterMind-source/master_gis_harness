---
description: "Inspect local LiDAR, build a DSM and pick coordinates in an offline 3D viewer, and verify GNU Gama 1D leveling results."
---

# 3D point clouds and geodetic surveying

English | [中文](3d-survey.zh.md)

<a id="what-problems-it-solves"></a>

## What problems it solves

Inspect local LiDAR in LAS or LAZ format. Build a digital surface model (DSM) on a metre grid, then open its terrain mesh in an isolated offline WebGL2 viewer. Pick a point on the mesh and attach its coordinates to a follow-up question.

Use GNU Gama to adjust a one-dimensional (1D) leveling network with one fixed benchmark height. Review the adjusted heights, residuals and overall statistical test before using the result.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#prepare-data-and-activate-capabilities)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and confirm the selection](#use-the-workbench-and-confirm-the-selection)
- [Verify deliverables and scientific limits](#verify-deliverables-and-scientific-limits)
- [Recover from common errors](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

## Prepare data and activate capabilities

Copy the inputs to a visible directory inside the authorized workspace. Use workspace-relative paths and avoid symbolic links and folders with names that start with a dot. Create a writable `runs/` directory for the outputs and choose fresh output names.

| Input | What to prepare |
| --- | --- |
| LiDAR point cloud | Put a local `.las` or `.laz` file in `assets/`. Keep the source notes for its horizontal coordinate reference system (CRS), elevation units and vertical datum. Ask the Host operator to provision a compatible PDAL build with LAS/LAZ support in the GIS runtime. |
| DSM grid | Use a projected horizontal CRS in metres. Specify the bounds, cell size and search radius in that CRS. Use bounds that span a whole number of cells. Verify the input height unit before building the 3D mesh. |
| 1D leveling network | Put the approved UTF-8 GNU Gama XML file, such as `assets/leveling.gkf`, in the workspace. Use one fixed benchmark height (`fix="z"`), unknown heights (`adj="z"`) and independent height differences (`dh`) in metres. Declare the observation weights, vertical datum and height type, and include the source `tol-abs` in millimetres in the XML. The Host operator approves the file and provisions the supported `gama-local` backend. [Leveling input and weights](../../packages/gis/survey-adjustment/README.md#deploy-and-invoke) |

In the desktop Launcher, **测量建模** (Survey modeling) selects **三维与点云** (`gis-pack-3d-pointcloud`, including `3d-web`) and **大地测量** (`gis-pack-geodesy-survey`). Verify the instance after selection. For these tasks, the source profile `gis-3d-survey` lists only `three_d.convert`, `three_d.convert_surface` and `three_d.web.prepare_viewer`, subject to asset approval. It omits point-cloud processing and leveling. [Choose and verify packs](operations.md#activate-domain-tools)

**Trusted Host setup.** For `3d-pointcloud`, configure `gis-pointcloud-io` (`pointcloud.io`) and `gis-pointcloud-surface` (`pointcloud.surface`) with the workspace, Python, PDAL and resource limits. For `geodesy-survey`, configure `gis-survey-adjustment` (`survey.adjust_network`) with the workspace, `backendPath`, `backendSha256` and approved `inputs`.

On a trusted built checkout, point `GIS_PACK_CONFIG` to a private JSON file mapping those plugin IDs to their complete settings. Save the output of `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-3d-pointcloud gis-pack-geodesy-survey` as a private Cordis overlay and start `dsh --profile gis-core --patch <file>`. Desktop selection alone cannot supply these settings. [Host overlay](../../packages/gis/bundle-manifest/README.md#business-profile-compiler)

**Required for mesh picking.** The [profile defaults](../../packages/gis/bundle-manifest/profiles.json) read JSON arrays from the Host environment. The desktop [supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) does not forward `GIS_3D_*`. Relaunch the trusted Host with the updated environment at each stage.

1. Before conversion, set `GIS_3D_DATASETS` and `GIS_3D_FRAMES` (both may be `[]` for a DSM alone). Register `runs/dsm.tif` in `GIS_3D_SURFACES` with its `id`, `path`, SHA-256 `revision` and verified `heightReference`. [Surface conversion](../../packages/gis/3d-conversion/README.md)
2. Before preparing the viewer, authorize the resulting `assets/<output_dir>/surface.glb` in `GIS_3D_WEB_INPUTS`. Supply the exact `path`, lowercase `sha256`, `objectId`, local `frameId`, `originM`, `source`, `sourceVersion`, `terms` and `attribution`. Check the up axis against the receipt and set `allowPreviewCopy: true` to permit embedding. The viewer's own SHA-256 is used later when opening it. [Viewer setup](../../packages/gis/3d-web/README.md#deploy-and-invoke)

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Copy the prompts you need into chat. Replace the example paths and the 10 m cell size with values for your survey.

### Inspect a point cloud

> Inspect `assets/points.laz` offline. Report the point count, bounds and embedded CRS. If a bounded PDAL classification readback is available, show the class codes, counts and sample size. Say which statistics cover the whole file and which come from a sample. Flag unavailable fields and any unknown elevation unit or vertical datum.

### Build a metric DSM

> Build a 10 m maximum-elevation DSM from `assets/points.laz`. First show me the verified projected CRS in metres, grid bounds aligned to the cell size and search radius. Pause for clarification if the CRS or units are unknown or inconsistent. Save the GeoTIFF as `runs/dsm.tif` and report the grid dimensions, valid cells, NoData cells and elevation range from readback.

### Open the 3D viewer and ask about a point

> Convert the registered `runs/dsm.tif` to a terrain GLB. Give me the GLB path, SHA-256 and frame receipt, then pause for Host approval. Once the operator has authorized the GLB and preview copy, prepare the offline WebGL2 viewer. Give me the `viewer.html` path and the viewer authorization SHA-256 from the receipt. Ask me to pick a point and attach it to my next message.

> Use the point attached to this message. Give me its X, Y and Z in the viewer's local metre frame. Explain what the mesh elevation represents and report the documented source height reference or say that it is unknown.

### Adjust a 1D leveling network

> Run a fixed-datum GNU Gama 1D leveling adjustment on the approved `assets/leveling.gkf` and write to `runs/leveling`. Check the directed height differences, weights and declared `tol-abs`. Read back `adjustment.json` and `gama.xml`. Report the benchmark, adjusted heights, signed residuals in millimetres, degrees of freedom, chi-square statistic and 95% global test result. If publication fails, give me the error and identify which checks failed when the output provides that detail.

<a id="use-the-workbench-and-confirm-the-selection"></a>

## Use the workbench and confirm the selection

1. In the workbench, open the generated `viewer.html` from the file pane. If the **3D Sandboxed Viewer** asks for authorization, enter the viewer artifact's SHA-256 from its receipt and click **Load authorized 3D viewer**.
2. Drag to orbit, scroll to zoom and click a surface on the canvas. Review the object, local X, Y and Z in metres, and frame in the selection summary.
3. Click **Attach selection** (添加选择到对话). The Host issues a one-time selection token (nonce), and the workbench adds the attachment to the chat draft. The countdown shows the time remaining until `expiresAt`. Send the follow-up before it reaches zero.
4. If the selection expires, remove any old attachment from the draft. Click **Clear and select again** (清除并重选), pick again on the canvas and confirm the new selection.

In a Chinese-language conversation, ask for two GIS summary cards in Chinese. For the point cloud, include the point count, extent, CRS and any bounded class counts with their sample size. For leveling, include adjusted heights, signed residuals, degrees of freedom, the chi-square statistic and the global test result. Use each chat summary to find the corresponding tool output or file and confirm its status there.

![Isolated WebGL2 terrain mesh with a picked coordinate attached to the chat draft](../assets/manual/manual-3d-pointcloud-picking.png)

The right pane shows an attached terrain pick and its countdown. The leveling summary at left shows an independent solution alongside a failed publication check.

<a id="verify-deliverables-and-scientific-limits"></a>

## Verify deliverables and scientific limits

| Deliverable | What to verify |
| --- | --- |
| LAS/LAZ readback | Compare file identity, point count, bounds and the embedded CRS with the source records. Keep LAZ readback bounded. A sample reports classes seen in the sampled records and cannot establish whole-file class totals or classification accuracy. |
| DSM GeoTIFF | Check the extent, resolution, valid-cell and NoData counts, and elevation range. The DSM uses the highest input Z within the search radius and retains the source height reference. Buildings, vegetation and outliers can appear as high values. |
| Terrain GLB and viewer | Check the GLB source receipt, frame and origin. The WebGL2 viewer picks intersections on the LAZ-derived DSM triangle mesh. Raw, ungridded LAZ point records are outside this viewer's scope. |
| GNU Gama output | Confirm the fixed benchmark, heights, residuals (adjusted minus observed), weights and degrees of freedom in `adjustment.json`. Recompute the chi-square statistic by summing squared residuals divided by their respective observation variances. In `gama.xml`, GNU Gama prints `sigmaRatio` and the global test limits to three decimals. Readback checks the ratio against the recomputed value at that precision and rejects contradictory residuals or test results. The supported GNU Gama adjustment covers fixed-datum 1D leveling only. A 95% global test pass leaves field accuracy and benchmark stability unverified. |

Verify the horizontal CRS, elevation unit and vertical datum separately. The DSM tool checks an embedded CRS against the requested projected CRS. For a file without embedded CRS, use a declaration backed by source records and verify that readback marks it `CALLER_DECLARED`. If any reference remains unknown, leave it unknown and pause before reprojection, overlay or elevation comparison. The viewer reports coordinates in its declared local frame.

<a id="recover-from-common-errors"></a>

## Recover from common errors

| Symptom | Recovery |
| --- | --- |
| `3d-pointcloud`, `3d-web` or `geodesy-survey` tools are unavailable | Ask the Host operator to check the [plugin settings and asset approvals](#prepare-data-and-activate-capabilities) on the active Host, including PDAL and the leveling backend. For `COPY_NOT_APPROVED`, confirm permission to embed the exact GLB before retrying. |
| The `.gkf` is invalid or missing `tol-abs` | Check the GNU Gama XML namespace, benchmark, point IDs, height differences and weights. Restore the source absolute tolerance in millimetres as `tol-abs`. Have the corrected input approved again. |
| Contradictory leveling observations or readback cause `OUTPUT_QC_FAILED` | Treat the output as unpublished. Check observation directions, units, weights and the fixed height against the field records. Check whether GNU Gama rejected an observation under `tol-abs` and whether the summary agrees with the residuals. Correct verified data errors before retrying. |
| WebGL2 unavailable in a headless or GPU-less browser | Use a browser that can create a hardware or software WebGL2 context and reopen the authorized viewer. The fallback shows artifact information while interactive picking is unavailable. |
| Selection expired | Remove any stale attachment, click **Clear and select again** (清除并重选), pick on the 3D canvas and attach the new selection before sending. |
