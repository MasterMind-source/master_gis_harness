---
description: "Read scientific data, compare batches, and package verified research results."
---

# Scientific data, batch aggregation and research reproducibility

English | [中文](workflows.zh.md)

Import scientific grids and geospatial tables, run a reviewed workflow across multiple samples, and archive the results with the records needed to reproduce the analysis.

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and packs

Install `gis-pack-foundation.dspack` for scientific import, the workflow canvas, and delivery. Use a separately authorized instance with `gis-pack-geoai-dev.dspack` for local Python operators and custom readers. Add `gis-pack-qgis.dspack` for signed QGIS Processing scripts and models. Have the operator register the inputs, approve the output location, and provision the offline scientific runtime. [Choose and verify packs](operations.md#activate-domain-tools)

| Task | Example inputs |
| --- | --- |
| Export a year of precipitation | Use NOAA GPCP monthly and daily NetCDF subsets for northeastern North America in 2024. To compare readers, use equivalent copies of the monthly grid in local HDF5, unsharded Zarr v3, and unfiltered Zarr v2. Keep the original dates, coordinates, and precipitation units. |
| Copy a geographic table | Use a GeoParquet table derived from New York City's public borough boundaries and GPCP statistics. For a separate station check, use NOAA GHCN-Daily observations and station metadata CSVs. Record sources and units separately for station data and gridded products. |
| Compare four Sichuan basins | Use the Minjiang sub-basin GeoPackage, Copernicus elevation raster, and one quality-flagged HDF5 subset per basin. |

<a id="ask-the-ai-directly"></a>

## Import scientific formats and refresh the catalog

1. **Refresh the catalog.** Have the host operator refresh metadata for the registered NetCDF, HDF5, Zarr, or GeoParquet source. Register the entire Zarr directory with its metadata and chunks. Review the variable, dimensions, CRS, and time or coordinate ranges for grids. For GeoParquet, check the geometry column, declared CRS, bounds, feature count, and fields. [Scientific metadata refresh](../../packages/gis/metadata-index/README.md)
2. **Request an export.** Specify the variable, time range, and separate output files. For a full-year precipitation export, include all available periods, and request a GeoParquet copy in the original format for the borough table.
3. **Reopen the outputs.** Check GeoTIFF bands against the source time order, grid dimensions, coordinates, units, and missing-value mask. Check the GeoParquet geometry and all source fields, including bounding boxes.

> Export the registered monthly and daily precipitation grids as separate GeoTIFF time series, and copy the borough GeoParquet with all fields and geometries. List each output with its time-period or feature count.

**Expected result** · Each grid has its own GeoTIFF with one band per selected time period. For the example inputs, expect 12 monthly bands or 366 daily bands and five boroughs in the GeoParquet copy.

![Precipitation time-series exports and the borough GeoParquet copy](../assets/manual/scientific-data-import.png)

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

## Build and approve a multi-step workflow

1. **Connect the steps.** On the workflow canvas, create a directed acyclic graph (DAG). For a readback check, connect the first GeoParquet copy to the input of a second copy step. Pin the current list of registered inputs in the review.
2. **Review the saved revision.** Match the approval card's four digests to the graph and dependencies, inputs and parameters, pinned assets, and resource budget. Choose **Allow once** for that revision. Request fresh approval whenever a bound value changes.
3. **Submit and verify the run.** Open the run in **Workflow** and wait for completion. Reopen both copies and compare their fields and borough boundaries with the source.

> Draft a two-step workflow that copies the borough GeoParquet and then reopens and copies the first output. Show me the saved workflow for approval before submitting it.

**Expected result** · The run record shows both completed steps and their receipts. Both copies retain all fields and borough geometries.

### Review and enable a signed extension

1. **Run an offline trial.** Use a small approved input with the exact Python operator, custom reader (codec), or QGIS script or model you intend to use.
2. **Verify the outputs and trial receipt.** For a scoring operator, check the declared range, such as 0–1. For a station reader, check point retention and DEM-sampled elevations. For a buffer model, check the polygons and their corresponding center points.
3. **Approve, sign, and mount the reviewed revision.** In a separately authorized developer instance, confirm the bound single-use approval card so the host rechecks digests, signs the bytes with the instance-isolated Ed25519 key, and mounts that revision across activation, custom readers, and optional QGIS Processing. Review the updated workflow if it uses the extension. [Author, approve, and manage local extensions](operations.md#approve-and-activate-extensions) · [QGIS review and approval](qgis-studio.md)

**Expected result** · The mounted extension matches the locally signed revision and the reviewed trial receipt.

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## Aggregate and compare batch runs

1. **Prepare the batch CSV.** Use one basin per row with a unique key (`string`), a file column declared as `path` or `resource`, and output locations. For a threshold comparison, keep the four basins and quality rule fixed. Vary only the elevation threshold, for example 900 m and 1,500 m.
2. **Review and run each revision.** Have the operator save the drafts and request approval for each run. Fan-out processes each CSV row separately. The reduce step summarizes verified row outputs.
3. **Compare completed runs in Workflow.** Check completed, reused, skipped, and failed counts before comparing values. Match rows by key and compare only runs with the same units, metric definitions, and sample groups.

> Compare the four-basin runs at 900 m and 1,500 m. Report retained cells by basin and highlight any differences in row status.

**Expected result** · The comparison identifies each run and matched basin, shows the row status, and reports the threshold-dependent counts.

| Metric | What it measures | How to read it |
| --- | --- | --- |
| Retained cells | Finite pixels that pass both quality and threshold rules. | Compare counts for the same basin and grid to measure the effect of the threshold. |
| Mean retained cells | Average retained-cell count across the included basins. | Check that both summaries include the same basins before interpreting the difference. |
| Completed, reused, skipped, failed | Counts by row outcome. | Review skipped and failed rows for gaps. Check the receipt before treating a reused row as equivalent to a newly completed row. |

![Completed batch runs, the comparison table, and both archives](../assets/showcase/batch-run-comparison.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## Export an engineering archive and RO-Crate

1. **Export both ZIPs from the verified run.** Have the operator use the run record to export the engineering archive and the RO-Crate 1.1 research archive. Include the batch summary when delivering a comparison.
2. **Open the engineering ZIP.** Reopen its checked rasters and result files. Match the entries and digests in `manifest.json` to the workflow receipts.
3. **Open the RO-Crate ZIP.** Check the tables, workflow receipts, and `ro-crate-metadata.json`. Verify that metadata links identify the correct files, inputs, and processing steps. Keep referenced large datasets accessible separately.

> Locate the engineering ZIP and RO-Crate for these runs. List their paths and the results or run records each contains.

**Expected result** · The engineering archive contains the deliverable files. The RO-Crate contains the tables and workflow records needed to trace those results to their data and processing steps.

![Batch comparison summary and delivery archive locations](../assets/manual/batch-research-delivery.png)

<a id="recover-from-common-errors"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Catalog entry is stale or lacks a coordinate range | The source changed or the bounded read could not resolve the range. | Refresh the registered source. Confirm any unknown range from the source metadata before selecting data. |
| `DUPLICATE_BATCH_KEY` | Multiple CSV rows share a key. | Edit the flagged rows, save a corrected revision, and request fresh approval for the updated input bytes. |
| Approval is invalid after an edit | The revision or one of the approved digests changed. | Review the saved revision, request fresh approval, and start the approved run in **Workflow**. |
| A batch was paused | The operator paused the run in **Workflow**. | Select **Resume**. Check newly completed and reused counts, and confirm reused timestamps and receipts match the earlier results. |
| The run failed after some rows completed | A later step, such as an optional chart, was refused or failed. | Inspect the completed row outputs and receipts. Resolve the failed step before treating the overall run as complete. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Known limitations

- Built-in readers accept supported numeric data on rectilinear or affine grids. Use self-contained HDF5 without external links, virtual datasets, or external filter plugins. Use local, unsharded Zarr v2 or v3 with supported numeric chunks. Decoding enforces limits on chunk count, decompressed bytes, and expansion ratio. [Supported layouts and limits](../../packages/gis/io-convert/README.md)
- Catalog refresh reads bounded headers or footers. Approval verifies the full file digest or the canonical Zarr store digest. Archive checks verify file integrity and run records. Evaluate the scientific suitability of the outputs separately.
- Ed25519 verification uses separate pinned keys for publisher releases, developer-test packs, and local authoring. Approval binds the reviewed bytes, and deployment checks the signature again. Developer access and each execution require separate decisions. Free-form GPU scripts are prohibited. [Local extension approval](../../packages/gis/agent-plugin-creation/README.md)
