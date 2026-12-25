---
description: "Import scientific grids and tables, orchestrate node workflows and table-driven batches, and export engineering and RO-Crate archives."
---

# Scientific Data, Batch Workflows and Reproducible Delivery

English | [中文](workflows.zh.md)

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

This manual covers **Pillar 2 (Scientific Formats)** and **Pillar 3 (Node Workflows, Batch Processing & Reproducible Delivery)**: NetCDF/HDF5/Zarr/GeoParquet import, visual DAG orchestration, table-driven multi-dimensional batch comparison, and dual engineering / RO-Crate delivery.

**Contents**

- [Prerequisites and integrated packs](#prepare-data-and-activate-capabilities)
- [Scientific format import and catalog refresh](#ask-the-ai-directly)
- [Visual node workflows and approval](#use-the-workbench-and-confirm-the-run)
- [Table-driven batch aggregation and comparison](#run-a-table-driven-batch)
- [Engineering ZIP and RO-Crate delivery](#verify-deliverables-and-scientific-limits)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and integrated packs

Install `gis-pack-foundation.dspack` for scientific import, node workflows, and delivery. For local Python operators or custom codecs, use a separately authorized instance with `gis-pack-geoai-dev.dspack`; add `gis-pack-qgis.dspack` for signed QGIS Processing scripts/models. Have the operator register inputs, approve output paths, and provision the offline scientific runtime. [Pack selection](operations.md#activate-domain-tools)

| Task | Signed integrated pack & example inputs |
| --- | --- |
| Annual precipitation export | `gis-pack-foundation.dspack` — NOAA GPCP 2024 monthly/daily NetCDF subsets for northeastern North America, plus local HDF5, unsharded Zarr v3, and unfiltered Zarr v2 copies preserving dates, coordinates, and units. |
| Geographic table copy | `gis-pack-foundation.dspack` — NYC borough GeoParquet with GPCP statistics and NOAA GHCN-Daily station CSVs (keeping station and grid units separate). |
| Four-basin batch comparison | `gis-pack-foundation.dspack` — Minjiang sub-basin GeoPackage, Copernicus DEM, and one quality-flagged HDF5 subset per basin. |

<a id="ask-the-ai-directly"></a>

## Scientific format import and catalog refresh

1. **Catalog refresh.** Have the host operator refresh metadata for registered NetCDF, HDF5, Zarr (full directory with chunks), or GeoParquet sources. Check variables, dimensions, CRS, time/coordinate ranges, geometry columns, and field schemas. [Scientific metadata refresh](../../packages/gis/metadata-index/README.md)
2. **Export request.** Specify variable, time range, and separate output files (all periods for annual precipitation, original format for GeoParquet).
3. **Independent readback.** Verify GeoTIFF band ordering, grid size, CRS, units, and NoData masks alongside GeoParquet geometries and bounds.

> Export the registered monthly and daily precipitation grids as separate GeoTIFF time series, and copy the borough GeoParquet with all fields and geometries. List each output with its time-period or feature count.

**Expected result.** Separate GeoTIFFs contain 12 monthly bands and 366 daily bands; the GeoParquet copy retains all five boroughs and fields.

![Precipitation time-series exports and the borough GeoParquet copy](../assets/manual/scientific-data-import.png)

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

## Visual node workflows and approval

1. **DAG composition.** Chain steps on the node canvas (e.g., feed the first GeoParquet copy into a second copy step for readback verification) and pin registered inputs.
2. **Four-digest approval.** Match the approval card's four digests (graph/dependencies, inputs/parameters, pinned assets, resource budget), select **Allow once**, and reapprove whenever any bound value changes.
3. **Execution and readback.** Monitor the run in **Workflow** and compare both outputs against the source.

> Draft a two-step workflow that copies the borough GeoParquet and then reopens and copies the first output. Show me the saved workflow for approval before submitting it.

**Expected result.** Both completed nodes record receipts, and both copies preserve all fields and borough geometries.

### Local extension trial and mounting

1. **Offline trial.** Trial the exact Python operator, custom codec, or QGIS script/model on a small approved input.
2. **Receipt check.** Verify declared value ranges, feature retention, or buffer/centroid outputs in the trial receipt.
3. **Bound approval and mounting.** In a separately authorized developer instance, confirm the single-use approval card so the host rechecks digests, signs with the instance-isolated Ed25519 key, and mounts the revision across activation, custom readers, and optional QGIS Processing. [Creation Mode lifecycle](operations.md#approve-and-activate-extensions) · [QGIS scripts](qgis-studio.md)

**Expected result.** The mounted snapshot matches the locally signed revision and reviewed trial receipt.

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## Table-driven batch aggregation and comparison

1. **Batch CSV table.** Declare one sample per row with a unique key (`string`), a file column typed as `path` or `resource`, and output locations. Keep basins and quality filters identical when comparing thresholds (e.g., 900 m vs. 1,500 m).
2. **Approval and fan-out/reduce.** Approve each revision; fan-out runs each row independently with checkpoint resume and skip-on-failure, and reduce summarizes verified row outputs.
3. **Cross-run comparison.** Inspect completed, reused, skipped, and failed counts before comparing matched keys under identical units and metric definitions.

> Compare the four-basin runs at 900 m and 1,500 m. Report retained cells by basin and highlight any differences in row status.

**Expected result.** The comparison matches runs by basin key and reports threshold-dependent retained-cell counts and row states.

| Metric | Meaning | Interpretation |
| --- | --- | --- |
| Retained cells | Finite pixels passing quality and threshold rules. | Compare identical basins/grids to isolate threshold effects. |
| Mean retained cells | Average retained cells across included basins. | Confirm both summaries include identical basins before comparing. |
| Completed / reused / skipped / failed | Row outcome counts. | Check skipped/failed rows for gaps and verify receipts before treating reused rows as equivalent. |

![Completed batch runs, the comparison table, and both archives](../assets/showcase/batch-run-comparison.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## Engineering ZIP and RO-Crate delivery

1. **Dual export.** Export both the engineering ZIP and the RO-Crate 1.1 research archive from the verified run record (including the batch summary for comparisons).
2. **Engineering archive check.** Reopen checked rasters/files and match digests against `manifest.json` and workflow receipts.
3. **RO-Crate check.** Verify tables, workflow receipts, and `ro-crate-metadata.json` links to inputs and processing steps while keeping large external datasets accessible separately.

> Locate the engineering ZIP and RO-Crate for these runs. List their paths and the results or run records each contains.

**Expected result.** The engineering ZIP delivers verified outputs; the RO-Crate traces those outputs back to inputs, parameters, and receipts.

![Batch comparison summary and delivery archive locations](../assets/manual/batch-research-delivery.png)

<a id="recover-from-common-errors"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Stale catalog entry or missing range | Source changed or bounded header read could not resolve bounds. | Refresh the registered source and verify bounds from source metadata. |
| `DUPLICATE_BATCH_KEY` | Duplicate row keys in the batch CSV. | Fix duplicate keys, save a new revision, and request fresh approval. |
| Invalid approval after edit | Revision or one of the four bound digests changed. | Review the saved revision, reapprove, and start the run in **Workflow**. |
| Paused batch run | Operator paused the run. | Click **Resume** and verify newly completed vs. reused row receipts. |
| Partial row completion with run failure | A downstream step (such as an optional chart) failed or was refused. | Inspect completed row receipts and resolve the failing downstream node. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries

- **Format limits.** Built-in readers support numeric rectilinear/affine grids, self-contained HDF5 (no external links, virtual datasets, or external filter plugins), and local unsharded Zarr v2/v3 with bounded chunk count, decompressed bytes, and expansion ratio. [Codec limits](../../packages/gis/io-convert/README.md)
- **Verification scope.** Catalog refresh reads bounded headers/footers; approval verifies full file or canonical Zarr digests. Archive checks verify integrity and receipts; scientific suitability requires independent judgment.
- **Trust domains.** Publisher releases, developer-test integrated packs, and local extensions use separate Ed25519 keys; free-form GPU scripts are prohibited. [Local extension trust](../../packages/gis/agent-plugin-creation/README.md) · [Back to overview](../../README.md)
