---
description: "Compute verified X, Y and Z statistics on approved LAS files with PDAL."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-pdal

English | [中文](README.zh.md)

## Summary

Compute verified X, Y and Z statistics on approved LAS files with PDAL.

## Table of Contents

- [Usage](#usage)
- [Configure and run](#configure-and-run)
- [Read the statistics and receipt](#read-the-statistics-and-receipt)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin exposes `gis_ext_pdal.run` with the fixed `las_xyz_stats_v1` recipe. The tested runtime is Fedora 43 x86-64 with PDAL `2.9.3-1.fc43`, Bubblewrap, util-linux and GNU coreutils. The plugin uses native DSH Session, sandbox policy and local subprocess services. It has zero GIS plugin dependencies.

## Configure and run

Set `workspaceRoot` to the canonical writable Session workspace, and create its real `runs` directory. Register each approved LAS in `datasets` with its workspace-relative `path`, lowercase hexadecimal `sha256` and `source` attribution. Set `binarySha256` and `librarySha256` to the hashes of the approved `/usr/bin/pdal` and `/usr/lib64/libpdalcpp.so.19`. Registration requires the three recipe stages and the approved version in a network-disabled namespace. Update the registration when source bytes or the approved deployment change.

Call the tool with `recipeId`, the approved `input` path and a fresh `output` directory name under `runs`. The LAS profile accepts uncompressed LAS 1.2 point format 0 or 1, exact record lengths and the metre-based EPSG:26918 GeoTIFF key profile. The source may include two fixed-length NIIRS10 survey records and the observed 148-byte survey trailer. The temporary reader copy contains the original point records and drops all VLRs. GeoTIFF keys are checked before processing. X is easting, Y is northing, and Z keeps its source coordinates. The result declares the vertical unit only when encoded by the approved unit key. The vertical reference stays unknown.

Defaults are 32 MB, 500,000 points and a 30-second wall deadline. A deployment can lower them or raise input and point limits up to 64 MiB and 1,000,000 points. One call at a time uses the fixed streaming stages `readers.las → filters.stats → writers.null`. The process receives a read-only snapshot and one writable metadata file capped at 1 MiB with a 512 MiB address-space limit. The tool accepts three parameters and rejects supplied pipeline definitions, remote URLs, path escapes and output replacement.

## Read the statistics and receipt

The tool returns all-point count, minimum, maximum and mean for each axis. The Host checks values against an independent LAS record scan and the PDAL metadata precision before publishing `statistics.json` and `receipt.json` together. The version 1 receipt identifies the original, reader snapshot, deployment, request, limits and hashes. The tool result includes the receipt path and hash. Consumers can verify both files independently and read the source attribution and QC method from the receipt.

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

- Engineering readback covers the approved LAS profile and observed output precision. Scientific validation is `UNVERIFIED`. LAZ, COPC, other CRS profiles, classification, remote inputs, arbitrary filters, Windows and general-purpose PDAL execution require separate acceptance. The package uses the locally installed backend and carries no PDAL binaries. Set `DSH_GIS_PDAL_BACKEND_READY=1` on the approved runtime for the keyless SDK replay. [SDK replay](../../../snapshots/sdk/gis-ext-pdal/snapshot.yml)
