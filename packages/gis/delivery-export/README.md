---
description: "Deliver Session artifacts as a bounded, verified local ZIP."
kind: package-bundle
---

# GIS delivery export

English | [中文](README.zh.md)

## Summary

Enable the disabled Cordis patch with native Tools, workspace files, fs, Session persistence and sandbox policy. Bind `workspaceRoot` to the exact private, non-nested Session directory. Configure the [sandbox runner](../sandbox-runner/README.md) for isolated ZIP creation. Set `maxSourceBytes` for combined input and `timeoutMs` for the entire call. Hard ceilings are 256 MiB per file, 512 MiB per call, 1 GiB per live Session and 120 s. A deployment may lower the limits.

## Table of Contents

- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Dev Note

The ZIP receipt includes a `gis.receipt.v2` card for source and archive byte counts. The reader checks the approved ASCII member names, sizes, CRC and digests. Packaging verifies byte integrity only.

The audited producer entry must grant `delivery` for the primary artifact kind. A valid preview receipt alone cannot authorize a ZIP member.

## Model Experience

### Archive receipt

#### What the model sees

Use `gis.delivery.export` with the exact callId and relative path of a successful, versioned GeoPackage or map PNG and a new ZIP leaf. Optionally add validationCallId for the same GeoPackage. Use the recorded call ID alone with the path and destination for a hash-matched `map.produce` PNG. For a thematic `map.export_layout` ZIP, supply both statisticsCallId and styleCallId. The exporter matches the input paths and hashes against the statistics and style receipts and verifies the shared zones GeoPackage. The manifest binds each member to its producer, including `data/zones.gpkg`, `data/zonal-statistics.json` and `map/style.json`. The result returns archive and manifest digests, consumption and packaging checks. Independent QC and scientific validity stay unverified. Native refusal codes guide the workbench retry policy.

#### Token effect

Each call adds paths, digests and counters, including `usage.workerRssKiB` for peak worker memory in KiB. Archive bytes stay in the workspace.

#### KV Cache effect

Appending the receipt preserves the existing prefix. Enabling or disabling the tool changes the tool list in the request.

## Known Limitations and Deferred Work

- Version 0.2 reads native event pairs directly. No other GIS tool is required. Deploy Session persistence and bind the exact root before enabling. Unknown producer versions fail closed. Layout receipts require the PyQGIS 3.44.12-Solothurn schema. TIFF export is unavailable. Validation covers headers and bytes, not GIS semantics. Logical logs are limited to 16 MiB and 20000 events. Use uncompressed local logs.

- ZIP_STORED members stream in 64 KiB chunks. At most four sources, one 64 KiB manifest and 128 KiB total overhead are allowed. The runner reopens the archive read-only and commits by exclusive rename after Session version checks. An unknown outcome blocks further exports pending reconciliation. Reservations belong to the active Session in one process. Use a single owner. Cross-process coordination, restart accounting and forced interruption of blocked kernel I/O remain unsupported.
