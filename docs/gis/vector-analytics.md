---
description: "Analyze urban parcels and buildings, evaluate spatial statistics and interpolation, and compare verified workflow runs in the GIS workbench."
---

# Urban vector analysis, spatial statistics and cross-run comparison

English | [中文](vector-analytics.zh.md)

<a id="what-problems-it-solves"></a>

## What problems it solves

Analyze which buildings lie near parcels or overlap a planning zone. Keep UTF-8 Chinese attributes, verify the coordinate reference system (CRS), and use a projected CRS in metres for distances. Repair invalid geometry, buffer features individually, intersect polygon layers, join by spatial relation, and package a GeoPackage and map in one ZIP. Pick a feature on the 2D map and attach it to a follow-up question.

Use Global Moran’s I to test spatial autocorrelation in a polygon attribute. Compare inverse distance weighting (IDW) and approved ordinary kriging on spatial holdouts from monitoring stations. Compare verified metrics from runs in the same session and download a spreadsheet-safe CSV.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#prepare-data-and-activate-capabilities)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and check results](#use-the-workbench-and-check-results)
- [Verify deliverables and scientific limits](#verify-deliverables-and-scientific-limits)
- [Recover from common errors](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

## Prepare data and activate capabilities

Open the workbench in the authorized workspace root or a visible subdirectory such as `projects/urban-study`. Metadata indexing rejects session paths with dot-prefixed components beneath the workspace root. Use session-relative paths, closed GeoPackages without active SQLite sidecars, and existing parent directories for new vector outputs. [Workbench setup](operations.md)

| Input | Preparation |
| --- | --- |
| Parcels, buildings and planning zones | Store each layer in a GeoPackage. Keep fields such as `名称` and `用途` in UTF-8. For overlay and spatial joins, start field names with a letter and keep each name within 63 UTF-8 bytes after any prefix or suffix. Use exact ASCII layer names, one letter followed by up to 62 letters, digits or underscores. |
| Output files and map | Use ASCII filenames such as `parcel-buffer.gpkg` and `urban-map.png`. For a map with `map.produce` v1, supply a single-band GeoTIFF in the same supported projected CRS as the overlay and a matching class-style JSON file. The v1 PNG and the delivery ZIP go at the session root. A ZIP name starts with an ASCII letter, can add up to 80 ASCII letters, digits, underscores or hyphens, and ends in `.zip`. |
| Monitoring stations | Start with a UTF-8 CSV with station ID, longitude, latitude, numeric observation, time and unit. Verify the source CRS, observation period and spatial support. Prepare a projected 2D point GeoPackage for IDW. In `observations.json` for kriging, use the same point coordinates and values, and provide target coordinates. Ordinary kriging accepts 3–400 observation sites and 1–2,000 target coordinates. Resolve duplicate coordinates and account for missing values before comparing. Keep the original CSV. |
| Administrative boundaries | Use them to define and check the study area. For Global Moran’s I, prepare polygons with a unique ID and a nonconstant numeric field, such as a district-level station summary. Have the Host register the dataset, layer, ID field and allowed value fields in `stat-pattern`. Use ASCII identifiers for this registration. Check that the chosen polygons form the intended neighbor graph. |

| Operation | CRS to use |
| --- | --- |
| Reproject with `vector.reproject` | The geographic CRS is `EPSG:4326`. The tool supports both directions between `EPSG:4326` and `EPSG:32654`, and forward transforms from `EPSG:4326` to `EPSG:32618` or `EPSG:26918` for layers within UTM zone 18N. Check the study area's coverage before choosing a target. |
| Buffer, overlay and join | Buffer in a projected CRS in metres. Overlay accepts matching two-axis EPSG definitions in metres or geographic degrees. Degree-based overlay uses planar longitude and latitude. Spatial join requires identical declared CRS WKT. Use one common local metric projection for the full pipeline. |
| Moran’s I and interpolation | Polygon contiguity uses the stored coordinates. For IDW, declare the same two-axis projected EPSG CRS as the point layer. The tool accepts metres or feet and performs no unit conversion. Use identical projected coordinates and study metadata for kriging. |

In the desktop Launcher, **地块制图** (Parcel mapping) selects `gis-pack-vector-data` and `gis-pack-cartography-pro`. Add **空间分析** (`gis-pack-spatial-analytics`) to include the statistics plugins, then verify the instance. Selecting a pack does not configure the backend or approve data or extensions. The agent can request eligible `lib/` tools by canonical name through `gis_set_active_tools` for the next model step. [Pack activation](operations.md#activate-domain-tools)

**Trusted Host setup.** For Moran’s I, configure `stat-pattern` with `workspaceRoot`, `backendRoot` and `datasets`. For IDW, verify that the `stat-interpolation` settings in [profiles.json](../../packages/gis/bundle-manifest/profiles.json) match the Host's Python and GDAL runtime, `trustedRoots` and resource limits. Supply complete overrides where needed.

On a trusted built checkout, point `GIS_PACK_CONFIG` to a private JSON file keyed by `gis-stat-pattern` and, for an IDW override, `gis-stat-interpolation`. The desktop Launcher runs the compiler without this variable in [packs.ts](../../packages/gis/launcher-core/src/packs.ts). Have the operator save the output of `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-spatial-analytics` as a private Cordis overlay and start `dsh --profile gis-core --patch <file>`. [Host overlay](../../packages/gis/bundle-manifest/README.md#business-profile-compiler)

Before starting the Host for kriging, the operator must separately configure `GIS_EXTENSION_STORE_ROOT` and `GIS_EXTENSION_PUBLIC_KEY_PATH` with absolute paths, keep the public key outside the store and provision the signed revocation log. Trial the `spatial-ml-attribution` operator from `lib/` offline, review the trial and explicitly approve the exact payload. The Host signs it with a trusted Ed25519 key and enables the verified snapshot. [Extension configuration](../../packages/gis/plugin-activation/README.md) · [Extension approval](../../packages/gis/agent-plugin-creation/README.md)

Creation mode in the Launcher requires a release staged with `--include-dev` and separate developer pack authorization. Once the snapshot is available, use `gis_extension_run_operator` with `extension_id: spatial-ml-attribution`, `mode: kriging` and input alias `observations.json`. Pin the approved snapshot in the workflow.

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Copy a prompt into the chat. Replace the example paths, fields and CRS with values from your study. The urban example assumes valid coverage in UTM zone 18N and a prepared `basemap.tif` and `basemap-style.json` in the target CRS.

### Parcel and building analysis

> Check the layers and CRS of `parcels.gpkg`, `buildings.gpkg` and `zones.gpkg`. Repair invalid polygons with `vector.geometry.repair` using `make_valid` before reprojection if necessary. Bring all inputs to `EPSG:32618` with `vector.reproject` where supported and check the resulting geometry. Use `vector.buffer` at 50 m with `dissolve: false` on parcels, keeping `名称` and `用途`. Intersect the buffers with zones using `vector.overlay.intersection`. Use `spatial.relate` to left join the buildings as A to the intersection layer as B with `intersects`. Include B's `用途` with the prefix `zone_` and report unmatched buildings and buildings with multiple matches. Save the join as `building-relations.gpkg`. If a check fails, pause and explain it. Use `map.produce` v1 to render `urban-map.png` titled “Urban exposure” with the `overlay` intersection layer over `basemap.tif` using `basemap-style.json`. Use `gis.delivery.export` in `bundle-mixed-v1` mode to package the join and PNG in `urban-delivery.zip`. Use the exact producer call IDs.

### Follow up on a picked feature

> Use the feature attached to this message. Tell me its layer, feature ID, available attributes and extent. If the selection is missing or expired, ask me to attach it again.

### Global Moran’s I and interpolation

> For the registered `districts` polygon layer with observation ID `district_id`, inspect Queen weights with `spatial.weights.inspect`, then run `spatial.pattern.analyze` on `mean_obs` with row-standardized weights, seed 42 and 999 permutations. Report Global Moran’s I, the two-sided permutation p-value, eligible observations and any exclusions or islands. Draft two separate workflow runs in this session for the same projected station observations. Use `spatial.interpolate` for IDW and the approved `spatial-ml-attribution` operator in `kriging` mode with a spherical variogram. Use the same observation field, unit, support, CRS, block size, fold count, seed and grid origin. Set kriging’s `validation.origin` to the lower-left corner of the IDW extent and use separate output locations for the runs. Show me the validation setup and output paths for approval. After both runs finish, report pooled RMSE, MAE, bias and the number of scored holdouts. Confirm the scored sites match before comparing the errors.

### Compare and export runs

> Help me identify the completed IDW and kriging runs in this session. Check whether they have the same dataset and split and matching definitions, units and formula versions for RMSE, MAE and bias. Use IDW as the baseline and tell me which rows can have a numeric delta. Flag mismatches without subtracting the values. Guide me to download the Host-generated `workflow-comparison.csv` in the Workflow tab.

<a id="use-the-workbench-and-check-results"></a>

## Use the workbench and check results

### Pick and attach a feature

1. Open the GeoPackage with **Preview** (**预览成果**) or from the file panel. Under **Interactive map** (**交互地图**), choose the layer and click a visible feature. Check the highlighted feature, layer and CRS in the selection summary.
2. Choose **Attach selection** (**添加选择到对话**) to add the selection to the chat draft. The Host issues a session-bound nonce and the preview shows a countdown from `expiresAt`. Send the question with the attached item before it expires.
3. If it expires, choose **Clear and select again** (**清除并重选**). This clears the highlight in one click. Remove any old attachment from the draft, click the feature again, and attach the new selection.

![A selected building buffer with the attachment in the chat draft and the remaining time in the selection summary](../assets/manual/manual-urban-vector-selection.png)

![Opening a vector result, selecting a feature and attaching it to the chat draft](../assets/manual/manual-demo-vector-selection.webp)

In the Chinese interface, **矢量处理与空间关联** cards show available facts such as output feature count, CRS and result path. Expand **原始参数与输出** to check the exact call inputs and result.

### Compare runs and download the table

Review the inputs, spatial split and output paths before approving each workflow. Once the runs have finished, open **Workflow** (**工作流**) and expand **Compare runs** (**跨运行对比**). Select at least two runs from this session, choose **Baseline** (**基线**), and click **Run comparison** (**生成对比**). [Review and run a workflow](workflows.md)

The table shows verified values by run and marks incompatible groups **Incompatible** (**不可比**). Change the baseline and regenerate the table to see deltas relative to that run. Select **Download CSV** (**下载 CSV**) to save `workflow-comparison.csv`. LiveShare grants comparison and export only to the session owner.

![Monitoring station study summary with Global Moran’s I and spatial holdout errors for IDW and ordinary kriging](../assets/manual/manual-spatial-stats-comparison.png)

<a id="verify-deliverables-and-scientific-limits"></a>

## Verify deliverables and scientific limits

| Check | What to verify |
| --- | --- |
| Geometry and pairwise budget | Check valid, finite XY geometry and the declared CRS in the outputs. Overlay requires nonempty polygon features and rejects Z/M, curves and self-intersections. The independent overlay check budgets the product of the two input feature counts. Use a bounded study subset when it exceeds the deployment limit. For a spatial join, check candidate and pair counts and inspect the expected one-to-many matches. |
| Non-dissolved buffer | With `dissolve: false`, check one output feature per source feature and verify the original field definitions, Chinese attribute values and nulls. Overlapping buffers can still produce multiple matches. |
| Engineering delivery ZIP | In `bundle-mixed-v1`, use the join's exact recorded path and producer `callId` plus the PNG producer’s `mapCallId` from the same session. Check `data/source.gpkg`, `map/map.png`, `report.json` and `MANIFEST_SHA256.json`. Match the archive members’ SHA-256 values and producer identities to the manifest and receipts. Archive verification establishes byte integrity. |
| Spatial statistics | `stat-pattern` reports one Global Moran’s I for the registered polygon field. Local indicators of spatial association (LISA) are outside its scope. Check the weights, exclusions and permutation assumptions before interpreting the p-value. For interpolation, inspect scored-site counts and coverage alongside errors. Sites outside training hulls or beyond IDW’s search constraints can change which holdouts are scored. |
| Metric comparability | Verified `metricFacts` need matching `dataset`, `split`, `name`, `unit`, `definition` and `formulaVersion` for a shared group. A delta is the selected run minus the baseline and requires exactly one numeric observation in each run within that group. Same-name variants are marked `incompatible` and cross-unit differences have no delta. |
| Freshness and CSV | Changes to a selected run’s `revision` or `leaseGeneration` invalidate the displayed comparison. Regenerate it before downloading. The Host checks current checkpoint evidence, redacts private paths from comparison fields and prefixes formula-like CSV cells with a literal apostrophe. |

<a id="recover-from-common-errors"></a>

## Recover from common errors

| Symptom | Recovery |
| --- | --- |
| `CRS_MISMATCH` in a join or workflow | Inspect both stored CRS definitions and units. Reproject valid inputs to a common supported CRS before the dependent step and update its layer references. Use a verified preprocessing route if the requested transform is outside the built-in pairs. |
| Invalid or self-intersecting geometry | Use `vector.geometry.repair` with `make_valid` and a new GeoPackage. If a valid single geometry must become its matching Multi type, review and allow `preserve_multi`. Check the repair result before retrying. |
| Layer or output name rejected | Reopen the dataset with an exact ASCII layer name. Use a new ASCII output filename and the required extension. For `map.produce` v1 and the ZIP, use a filename at the session root, such as `urban-map.png` or `urban-delivery.zip`. |
| Selection expired or nonce invalid | Remove the old draft attachment. Use **Clear and select again** (**清除并重选**) when shown. Refresh the preview if the file changed, then pick and attach the feature again in the same session and send before the countdown ends. |
| `incompatible` or no numeric delta | Check dataset, split, units, metric definition and formula version. For IDW and kriging, check whether they scored different sites. Rerun with matching inputs and a reviewed validation setup. If a group has multiple values or a missing baseline value, inspect the observations before changing the run selection. |
| Comparison table is empty | Choose runs with current verified `metricFacts` carrying dataset and split. When each run has facts but they share no homogeneous group, the table can show separate rows without deltas. Finish or rerun the workflow steps that produce comparable evidence. |
| Viewing through LiveShare | A read-only share allows viewing within its grants. Comparison and CSV export remain owner-only even with a writable share. Ask the owner to run the comparison and download the CSV. |
