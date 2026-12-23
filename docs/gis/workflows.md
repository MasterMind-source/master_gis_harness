---
description: "Read scientific data, compare batches, and package verified research results."
---

# Scientific data, batch aggregation and research reproducibility

English | [中文](workflows.zh.md)

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

## ① What this guide helps you do

Turn a year of rainfall grids into files you can reopen and check, or run the same calculation for several watersheds and see what changes when you raise a threshold. Keep the results and the record of how you obtained them for a colleague to review.

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## ② Which pack to install and what real data to prepare

Select `gis-pack-foundation.dspack` for scientific import, the workflow canvas and delivery. Add `gis-pack-geoai-dev.dspack` in a separately authorized developer instance for local Python operators and custom readers, and add `gis-pack-qgis.dspack` for signed QGIS Processing scripts and models. Have the operator register the input files, approve the output location and provision the required offline scientific runtime. [Choose and verify packs](operations.md#activate-domain-tools)

| Task | Data to prepare |
| --- | --- |
| Read a full year of rainfall | Use NOAA GPCP monthly and daily NetCDF subsets for northeastern North America in 2024. Keep the original dates, coordinates and precipitation units. Prepare equivalent copies of the monthly grid in local HDF5, unsharded Zarr v3 and Zarr v2 without filters. |
| Keep a geographic table intact | Use a GeoParquet table derived from New York City's public borough boundaries and GPCP statistics. NOAA GHCN-Daily station observations and station metadata CSVs are useful for a separate station-based check. Keep station records and gridded products identified by their own sources and units. |
| Compare four Sichuan basins | Prepare the Minjiang sub-basin GeoPackage, Copernicus elevation raster and four basin-level HDF5 subsets with quality flags. Put one basin per CSV row, with a unique key, input file and output location. Use the same four basins and quality rule for both thresholds. |

<a id="ask-the-ai-directly"></a>

## ③ What to tell the assistant directly

The following excerpts come from live `deepseek-flash` conversations. The English examples are translations of the recorded Chinese turns.

### Read and save the rainfall and borough data

> Check the datasets already registered in the workspace. Read and save the five rainfall grids separately, with their original times and grids. Keep all periods for the full year. Save the New York borough file in its original format and keep all fields and boundaries. When you're done, give me a six-row table. Put only the output filename and the number of time periods on each row, and the number of boroughs on the New York row.

![Five precipitation grid exports and the five-borough GeoParquet result](../assets/manual/scientific-data-import.png)

### Try a two-step workflow

> Make a two-step checking workflow for the original New York borough statistics table. First save a complete copy in the original format, then read that copy back and save it again as a second file. Keep all fields and the five borough boundaries in both files. Connect the two steps, include the workbench’s current list of registered data in the review, and ask for confirmation in chat. After I click Allow, submit the whole run. Just tell me when it has been submitted, and I’ll wait for it to finish on the Workflow page.

### Compare two runs and find the archives

> Please review the comparison for the four western Sichuan basins at 900 m and 1,500 m. Which numbers changed? Also check what the engineering package and the delivery package with source and process information contain, and tell me where the files are.

![Flash readback of the Sichuan comparison and the two delivery archives](../assets/manual/batch-research-delivery.png)

![Completed workflow runs, the comparison table and both archives](../assets/showcase/batch-run-comparison.webp)

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

<a id="verify-deliverables-and-scientific-limits"></a>

## ④ How to read cards, approve runs and verify outputs

1. **Open the decoded files.** NetCDF, HDF5 and both Zarr versions returned GeoTIFF time series. The monthly copies each contain 12 bands on a 5 × 7 grid. The daily NetCDF contains 366 bands on a 13 × 16 grid, with 429 missing cells across the series. Check the order of the dates, the coordinates, units and missing-value mask. The GeoParquet export retains five boroughs, their geometries and all source fields, including bounding boxes.
2. **Read the approval card before clicking Allow once.** Check the proposed steps and dependencies in the workflow graph (DAG), the parameters, the registered inputs and the resource budget. The approval binds a separate digest for each of these four items. Check the saved revision as well. A change to a bound item requires fresh approval.
3. **Open the completed run in Workflow.** Fan-out runs each CSV row separately. The reduce step summarizes the verified outputs. Compare completed, reused, skipped and failed rows before comparing numbers. In the Sichuan run the mean retained-cell count fell from 115,109.25 at 900 m to 91,062.50 at 1,500 m. The count is of finite pixels retained by the quality and threshold rules. Compare runs with matching units, metric definitions and sample groups.
4. **Open both ZIP files and inspect their manifests.** The engineering archive contains the checked raster and result files. The RO-Crate 1.1 archive contains tables, workflow receipts and metadata linking the process and files. Check its `ro-crate-metadata.json` and referenced files against the run. In the recorded batch, the operator prepared the drafts and exported from the verified run record. Flash requested the baseline approval and later read back the comparison and archives.
5. **Review a custom extension before enabling it.** Test the exact Python operator, file reader (codec), or QGIS script or model offline on a small approved input. Check the output and trial receipt, then have the operator approve, locally sign and mount that same revision. In the live examples, the Python operator produced scores from 0 to 1, the codec preserved 243 station points with elevations sampled from a DEM, and QGIS returned 64 buffer polygons and 64 center points. [QGIS review and approval](qgis-studio.md)

<a id="recover-from-common-errors"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## ⑤ How to recover in plain language

If the CSV draft flags `DUPLICATE_BATCH_KEY`, open the highlighted rows, correct the duplicate key and save the reviewed version. The verified recovery flagged rows 2 and 3, saved revision 2 and obtained approval on the updated input bytes. Once the corrected draft is saved, use this excerpt from the live follow-up in the context of your saved run.

> Please find the version I just saved and show me what I need to confirm this time. After I approve it, leave it ready to start. I'd like to start it myself in the interface and try pausing halfway through and then continuing.

In the same run, the operator clicked **Pause**, then **Resume** in Workflow. It finished with two newly completed entries and two reused entries whose timestamps and receipts remained identical. Check those counts after resuming. When the optional chart step was refused in an earlier run, the completed sample outputs could still be checked and the overall run showed failure.

<a id="honest-boundaries-and-advanced-tips"></a>

## ⑥ Honest boundaries and advanced tips

- Scientific readers accept supported rectilinear or affine layouts and numeric data. Keep HDF5 self-contained, with no external links, virtual datasets or external filter plugins. Use local, unsharded Zarr v2 or v3 stores with supported numeric chunks. Open the entire store directory and keep its metadata and chunks together. Decoding enforces limits on chunks, expanded bytes and compression ratio. [Supported layouts and limits](../../packages/gis/io-convert/README.md)
- Ed25519 signatures are checked in three separate trust domains for publisher releases, developer-test packs and local authoring. Use the key pinned for the intended domain. Trial approval applies to the reviewed bytes and deployment checks the signature again. Free-form GPU scripts are prohibited. Developer access and each approved execution are separate decisions. [Local extension approval](../../packages/gis/agent-plugin-creation/README.md)
