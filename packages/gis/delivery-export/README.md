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

For `bundle-typed-v2`, supply the primary path and call ID plus one to seven distinct `additionalCallIds` from the same source Session. Each recorded GeoPackage or PNG must declare its CRS. The ordered ZIP contains spatial data or map images, `report.json` and `MANIFEST_SHA256.json`. A separate read-only sandbox run verifies each member, including both JSON documents, before publication. The receipt lists `members` and `manifest`. The archive hash in the verified facts covers the complete manifest and all member bytes.

Host DAG delivery uses `verifyDagRunDelivery` with the workflow service, Session identity, run ID, scheduler verifier and an authorized stream reader. `verifyDagDelivery` accepts a bundle already obtained from that Host. Both hash the bytes supplied through the reader, check recorded sizes when present and return checked receipts plus measured member sizes. The Host caller pins delivery sources and uses `current()` before publishing to detect a changed run.

## Model Experience

### Archive receipt

#### What the model sees

Use `gis.delivery.export` with the exact callId and relative path of a successful, versioned GeoPackage or map PNG and a new ZIP leaf. Optionally add validationCallId for the same GeoPackage. Use the recorded call ID alone with the path and destination for a hash-matched `map.produce` PNG. For a thematic `map.export_layout` ZIP, supply both statisticsCallId and styleCallId. The exporter matches the input paths and hashes against the statistics and style receipts and verifies the shared zones GeoPackage. The manifest binds each member to its producer, including `data/zones.gpkg`, `data/zonal-statistics.json` and `map/style.json`. The result returns archive and manifest digests, consumption and packaging checks. Independent QC and scientific validity stay unverified. Native refusal codes guide the workbench retry policy.

#### Token effect

Each call adds paths, digests and counters, including `usage.workerRssKiB` for peak worker memory in KiB. Archive bytes stay in the workspace.

#### KV Cache effect

Appending the receipt preserves the existing prefix. Enabling or disabling the tool changes the tool list in the request.

## Known Limitations and Deferred Work

- Session logs must be local, uncompressed and within 16 MiB and 20000 events. Unknown producer versions fail closed. Layout receipts require PyQGIS 3.44.12-Solothurn. The exporter checks recorded CRS declarations and file headers. It does not certify spatial accuracy.

- ZIP_STORED members stream in 64 KiB chunks. Typed bundles allow eight sources and legacy modes allow up to four. The manifest is limited to 64 KiB and total overhead to 128 KiB. Publication uses exclusive rename after Session checks. An unknown outcome blocks exports pending reconciliation. Reservations require one process per active Session and do not survive restarts.
