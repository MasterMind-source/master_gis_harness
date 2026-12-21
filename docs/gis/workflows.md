---
description: "Index scientific datasets, validate CSV batches, compare verified workflow runs, and archive reproducible research results."
---

# Scientific data, batch aggregation and research reproducibility

English | [中文](workflows.zh.md)

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

## What problems it solves

Index NetCDF, HDF5, Zarr and GeoParquet metadata and decode selected data in a local OCI sandbox with networking disabled. Decode Cloud Optimized GeoTIFF (COG) bands or overviews through the same offline runtime. Use the index to choose variables, time slices and spatial inputs before processing them.

Fan out a CSV manifest by sample key, then collect verified results in a deterministic `kind: "reduce"` node. Render statistical charts with Chinese, Japanese or Korean (CJK) labels when the chart runtime has a suitable font. Compare verified metrics from two runs in the same session, request a controlled 6 GiB memory tier for scientific decode when needed, and archive the run evidence and lightweight outputs in a RO-Crate 1.1 ZIP.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#prepare-data-and-activate-capabilities)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and confirm the run](#use-the-workbench-and-confirm-the-run)
- [Verify deliverables and scientific limits](#verify-deliverables-and-scientific-limits)
- [Recover from common errors](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## Prepare data and activate capabilities

1. Open the authorized workspace or a visible child directory. Use workspace-relative paths with no dot-prefixed components. Inside an authorized `.zarr` store, the metadata files `.zgroup`, `.zarray`, `.zattrs` and `.zmetadata` are allowed. Keep the store and its members together, with access to the complete inventory and no linked files.
2. Scientific decoding requires a trusted Host deployment. Before starting `dsh --profile gis-core`, the operator must set `GIS_IO_RUNTIME_MANIFEST` to the absolute path of the measured runtime manifest. The [profile](../../packages/gis/bundle-manifest/profiles.json) uses it for `gis-io-convert` (`runtimeManifest`) and disables the plugin when it is missing. Desktop pack selection cannot supply the manifest. [supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) does not forward this variable from the desktop Launcher.
3. Enable the metadata index and scientific OCI configuration in the GIS profile. Have the Host call `refreshScientific` on each supported file or Zarr root using the local `gis-oci-sci:v9` image. The `gis_metadata_index.query` tool reads existing records. For a COG within the preview budget, the Host can index its GeoTIFF preview with `refreshPreview`. Use `gis_format_decode` with `format: cog` to decode it. [Scientific indexing](../../packages/gis/metadata-index/README.md)
4. Use `gis_format_decode` for built-in scientific decode, including GeoParquet. For QA bit masking on NetCDF or HDF5, have the Host review and enable the signed `cf-qa-scientific-codec` from `lib/`. For spatiotemporal validation, enable the signed `spatiotemporal-validation` operator through the same review process and call `gis_extension_run_operator`. Pin the approved extension snapshot if you use one in a workflow. [Extension approval](operations.md#approve-and-activate-extensions) · [Scientific decode](../../packages/gis/io-convert/README.md)
5. For the optional 6 GiB scientific decode tier, set `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6` before starting the Host or desktop Launcher. The `scientific-memory-6gib` setting requires `sci` in `L1_OCI` and a workflow `maxRamMiB` of at least 6144. Leave the variable unset for standard operation. Scientific metadata inspection keeps its own memory budget.

Prepare each CSV with unique, nonempty headers and the same number of cells in every record. Quote cells that contain commas, quotes or newlines and double any quotes inside a quoted cell. Declare the types of the selected columns and map workspace paths to the corresponding input ports. Use one row per sample key in each source. When joining tables, use the same key fields, types and values across the sources. Give every sample a distinct output destination.

```csv
dataset,split,slot,path
station-survey,all-sites,1,science/stations-north.parquet
station-survey,all-sites,2,science/stations-south.parquet
```

The Host rejects malformed tables, missing fields, duplicate or unmatched sample keys, invalid paths, output collisions and credential columns used in keys, input bindings or output templates. Pairing against a workspace listing requires a complete authorized scan. Leave file digests for the Host to measure. [Batch manifest and graph compiler](../../packages/gis/agent-planning/README.md#compile-a-workflow)

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Copy a prompt into the AI chat and substitute your study paths, fields and run names. If a prompt requires a Host operation your profile cannot invoke, ask the instance operator to perform that operation.

### Index a scientific directory

> Under `science/`, identify the visible NetCDF files, Zarr roots and GeoParquet files. Ask the Host to call `refreshScientific` for each supported source, then use `gis_metadata_index.query` to summarize the records. List variables, dimensions, coordinate ranges, time units and calendars for arrays. For GeoParquet, report the primary geometry, CRS, bounds, feature count and fields. Mark unknown values and keep every source read-only.

### Draft a batch and chart

> Use `samples.csv` to draft a `gis-workflow.v2.json` workflow. Pair by `dataset`, `split` and `slot`, bind `path` to `input_path`, and set a new output directory per sample. Fan out `gis_format_decode` with `format: geoparquet` and collect the verified `value` results in a `kind: "reduce"` node. Use `numeric-summary` with `strategyVersion: 2` and `valueField: "row_count"`. Connect its `chart` output to the `chart` input of `map.statistics.chart` and use the title “样本要素数”, axis labels “样本” and “要素数（个）”, and PNG output under a new path in `runs/`. Validate with `gis.workflow.validate`. When it passes, use `gis.workflow.create` to prepare a run. Show me the sample count, any conflicts and the destinations, then wait for my approval before running.

### Compare two runs and export CSV

> Find the two completed seasonal or parameter runs in this session. Use the first as the baseline. Check the recorded dataset, split, unit, metric definition and formula version. Compare only verified values in the same group and explain any incompatible groups. Guide me to download the Host-generated `workflow-comparison.csv` from the Workflow tab.

### Archive a completed run

> Prepare a RO-Crate 1.1 ZIP for the completed run I select. Ask the Host operator to use `exportResearchRoCrate` with the verified receipts and batch summary. Include the chart and small tables, record the graph, parameters and reduction, and reference large datasets with their recorded identities. Check the archive limits and give me the ZIP path and SHA-256 after verified publication.

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## Use the workbench and confirm the run

1. **Review the manifest.** In **Workflow** (工作流), select the run and choose **Open canvas** (打开画布). Under **CSV draft manifest** (CSV 草稿清单), check the declared column types, sample keys, input slots and referenced paths. Use **Validate** (校验) to check the draft. The canvas labels the preview **Unverified local preview** (未核验的本地预览) even after the Host confirms its structure. It highlights rows or cells involved in Host diagnostics and separately marks formula-like cells, which it displays as text.
2. **Save and approve.** Choose **Save revision** (保存修订) after editing and validating the draft. The Host rereads the referenced inputs and measures their current file identities before saving. In **Digests awaiting approval** (待批准的运行摘要), or in the approval card from `gis.workflow.approve`, review the graph (`graphDigest`), parameters (`paramsDigest`), asset snapshot (`assetSnapshotDigest`) and resource budget (`budgetDigest`). Check `revision` and `leaseGeneration` as well. The Host requires all six values to match. Recheck the current run if any value changes before choosing **Approve** (批准).
3. **Track the batch.** Choose **Run** (运行). Fan-out processes samples serially. In the node list, `fanOutProgress` shows succeeded, reused, skipped and failed samples, with running, pending or aborted counts when present. The `reduce` node shows whether it is waiting, ready, aggregating, complete or stopped. Check completed and skipped counts, summary statistics and coverage flags before opening the chart.
4. **Compare verified runs.** Expand **Compare runs** (跨运行对比), select at least two runs from the current session, choose **Baseline** (基线), then click **Run comparison** (生成对比). Read the value and delta table and inspect **Incompatible** (不可比) groups before interpreting any differences. Choose **Download CSV** (下载 CSV) to save `workflow-comparison.csv`. The Host quotes each cell and prefixes formula-like or control-character text with a literal apostrophe to prevent spreadsheet evaluation. In LiveShare, comparison and export are restricted to the session owner.

![Workflow canvas with scientific decode, reduction, chart nodes and the CSV draft preview](../assets/manual/manual-scientific-csv-draft.png)

![Same-session comparison with a baseline, verified values and deltas](../assets/manual/manual-demo-batch-cross-run.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## Verify deliverables and scientific limits

| Check | What to verify |
| --- | --- |
| Indexed metadata | `refreshScientific` inspects NetCDF classic or NetCDF-4, HDF5 and Zarr v2 or v3 through bounded reads of headers and coordinates. Extents beyond the coordinate budget can be `unknown`. For `.geoparquet` or `.parquet`, it checks GeoParquet geometry metadata and reads the bounded footer for schema, feature count, CRS and reported bounds, without scanning the feature rows. |
| Content identity | The index records stat-based discovery evidence with `sourceHash: null`. Workflow approval streams SHA-256 outside SQLite write transactions, using one root digest per Zarr store from the ordered member paths, byte counts and hashes. The default 512 MiB limit covers all distinct batch inputs together. To raise it, the Host must increase `content.maxBytes` and explicitly enable `content.allowLargeFiles`. |
| Reduction and chart | `numeric-summary` accepts finite observations from −10¹⁰⁰ to 10¹⁰⁰. It emits a keyed table and summary with counts, min, max and mean. Version 2 adds the median. Its `chart-data` is a box plot of the first 10,000 completed samples in key order, with a truncation flag when more are present. The summary uses all completed samples. Inspect coverage and the rendered CJK labels before sharing the figure. |
| Skips and uncertain results | Only explicitly approved business codes `BUSINESS_DATA_EMPTY`, `BUSINESS_VALIDATION_FAILED`, `BUSINESS_NO_VALID_PIXELS` and `BUSINESS_RULE_REJECTED` qualify for skipping before publication. The Host must allow the code and the reduction must accept it. An all-skipped batch stops by default. An approved `allowAllSkipped: true` yields an empty summary with null statistics and no chart data. System and security failures stop dispatch. An unresolved non-idempotent result stops with `UNVERIFIED_RESULT`. |
| Scientific memory | A reservation with `ram_mib > 4096` requires the broker to have no unsettled leases and blocks any new reservation until it settles. The 6 GiB OCI tier needs the full 6144 MiB grant. Linux admission uses the lower of host `MemAvailable` and the remaining capacity of the process cgroup and its ancestors, with 1 GiB reserved for the host. Insufficient headroom gives `RAM_HEADROOM`. A refusal leaves the job stopped without an automatic downgrade. |
| RO-Crate 1.1 | Preflight allows 512 KiB per generated metadata document, batch summary file or inline reduction, 64 ZIP members including generated files, 32 MiB for the complete ZIP, and 8 MiB per member. Check `ro-crate-metadata.json`, `receipts/dag-receipts.json`, the chart and table outputs, and the external dataset identities. Keep the referenced data available for reruns. Verified archive bytes establish file integrity. Assess scientific validity separately using the study design and quality checks. [Research export](../../packages/gis/delivery-export/README.md) |

<a id="recover-from-common-errors"></a>

## Recover from common errors

| What you see | How to recover |
| --- | --- |
| `GIS_METADATA_INDEX:PATH` for a hidden path | Move the dataset to a visible authorized workspace path and refresh it. Keep the allowed Zarr metadata files in their store. |
| CSV conflict, formula-like text or a file edited since validation | Fix the highlighted key, column, path or destination and validate again. Review whether formula-like text is intentional. Save the revision so the Host remeasures the current files, then approve the refreshed digests. If a file changes during measurement and the save fails, stabilize it and retry. |
| `RAM_HEADROOM` on the 6 GiB tier | Free RAM or raise the applicable cgroup limit, then retry. To return to standard memory, unset `GIS_SCIENTIFIC_MEMORY_TIER_GIB` and restart the Host. On desktop, fully quit and relaunch the entire Launcher from the updated environment. Its resident Core inherits the setting at startup, so restarting one instance cannot refresh it. Review the budget before running. The Host never switches tiers automatically. |
| `ALL_REDUCE_ITEMS_SKIPPED` | Inspect the skip codes and fix the inputs until at least one sample succeeds. Allow all-skipped output only when an empty result is meaningful and you have removed dependent chart rendering. |
| RO-Crate size or file-count refusal | Read the reported limit. Reduce the eligible charts, tables or reports in the export run, or split the study into smaller runs. Keep bulk inputs as external references. Retry export at an unused ZIP path. |
| `incompatible` in the run comparison | Check dataset and split as well as unit, definition and `formulaVersion`. Align the study inputs and metric specification and rerun if you need a numeric delta between the groups. |
| Batch paused or interrupted | In **Workflow** (工作流), check the saved run and choose **Resume** (继续) when it is eligible. Completed samples are reused when their approved input digests and verified execution evidence still match. Give any changed sample a new destination if the earlier result already occupies its path. Reconcile pending publication first if the Host reports `UNVERIFIED_RESULT`. [Workflow Host](../../packages/schedule/schedule/README.md) |
