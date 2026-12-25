---
description: "Inspect, filter, classify and rasterize approved LAS point clouds with PDAL."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-pdal

English | [中文](README.zh.md)

## Summary

Inspect, filter, classify and rasterize approved LAS point clouds with PDAL.

## Table of Contents

- [Usage](#usage)
- [Configure and run](#configure-and-run)
- [Read the statistics and receipt](#read-the-statistics-and-receipt)
- [Recipe selection](#recipe-selection)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The optional Host plugin runs `gis_ext_pdal.run` with the original `las_xyz_stats_v1` statistics recipe through the [shared runner](../sandbox-runner/README.md). The isolated Python worker verifies PDAL 2.9.3 and its library before invoking the CLI.

## Configure and run

Set `workspaceRoot` to the canonical writable Session workspace, and create its real `runs` directory. Register each approved LAS in `datasets` with its workspace-relative `path`, lowercase hexadecimal `sha256` and `source` attribution. Set `binarySha256` and `librarySha256` to the hashes of the approved `/usr/bin/pdal` and `/usr/lib64/libpdalcpp.so.19`. Registration requires the three recipe stages and the approved version in a network-disabled namespace. Update the registration when source bytes or the approved deployment change.

Call the tool with `recipeId`, the approved `input` path and a fresh `output` directory name under `runs`. The LAS profile accepts uncompressed LAS 1.2 point format 0 or 1, exact record lengths and the metre-based EPSG:26918 GeoTIFF key profile. The source may include two fixed-length NIIRS10 survey records and the observed 148-byte survey trailer. The temporary reader copy contains the original point records and drops all VLRs. GeoTIFF keys are checked before processing. X is easting, Y is northing, and Z keeps its source coordinates. The result declares the vertical unit only when encoded by the approved unit key. The vertical reference stays unknown.

Defaults are 32 MB, 500,000 points and a 30-second wall deadline. A deployment can lower them or raise input and point limits up to 64 MiB and 1,000,000 points. The original statistics call uses the streaming stages `readers.las → filters.stats → writers.null`. The process receives a read-only snapshot and one writable metadata file capped at 1 MiB with a 512 MiB address-space limit. The tool rejects supplied pipeline definitions, remote URLs, path escapes and output replacement.

## Read the statistics and receipt

The tool returns all-point count, minimum, maximum and mean for each axis. The Host checks values against an independent LAS record scan and the PDAL metadata precision before publishing `statistics.json` and `receipt.json` together. The version 1 receipt identifies the original, reader snapshot, deployment, request, limits and hashes. The tool result includes the receipt path and hash. Consumers can verify both files independently and read the source attribution and QC method from the receipt.

<a id="recipe-selection"></a>
## Recipe selection

For metadata use `las_metadata`. Select `las_outlier`, `las_range` or `las_smrf` for a new LAS, `las_dtm` or `las_dsm` for a GeoTIFF, or `las_crop_reproject` for a bounded crop in EPSG:26918 exported to EPSG:4326. Elevation and crop bounds use source coordinates. Raster resolution is in metres. The worker builds each pipeline from declared stages and options.

Send `recipeId`, the builtin `assetSnapshotDigest` shown in the tool definition and optional `parameters`. For a pack, configure `assetRegistryRoot` and provide the asset registry peer. Use the pack recipe ID and its exact snapshot SHA-256. The Host and worker verify that revision independently. Packs can set defaults and bounds for declared operations, and each value must satisfy the adapter limits. The receipt records the recipe ID, recipe hash and snapshot digest.

## Dev Note

None.

## Model Experience

### Local LAS statistics

#### What the model sees

`gis_ext_pdal.run` — The recipe, the verified per-axis statistics, CRS and unit labels, QC status and the receipt reference. Rejected calls return a bounded error.

#### Token effect

The three per-axis summaries and the receipt reference are bounded. Point records and backend metadata stay outside model context.

#### KV Cache effect

The enabled tool schema joins the request tool set. Results enter normal tool history.

## Known Limitations and Deferred Work

- Engineering readback covers the approved LAS profile and observed output precision. Scientific validation is `UNVERIFIED`. LAZ, COPC, other input CRS profiles, remote inputs, arbitrary filters, Windows and general-purpose PDAL execution require independent verification. The package uses the locally installed backend and carries no PDAL binaries. Set `DSH_GIS_PDAL_BACKEND_READY=1` on the approved runtime for the keyless SDK replay. [SDK replay](../../../snapshots/sdk/gis-ext-pdal/snapshot.yml)
