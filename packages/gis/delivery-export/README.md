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

For `map.produce_cartography`, pass the invoking Session's call ID and the exact `runs/<run>/layout.png` path in `single-v1` mode without companions. The exporter checks the original `production.json` bytes against the receipt and pins both files through publication. Only the unique sibling layout qualifies. Its size, SHA-256 and PNG header must match. The ZIP contains `map/map.png` and the delivery manifest. The production JSON counts toward the input limit and stays out of the ZIP.

For a single chart PNG, pass the `map.statistics.chart` call ID and the exact path from `outputs`. The Session tool requires successful readback and a matching SHA-256. It reports `GIS_DELIVERY_SOURCE_CHANGED` when the source digest differs, `GIS_DELIVERY_GPKG_FORMAT` for an invalid GeoPackage database or header, and `GIS_DELIVERY_OUTPUT_EXISTS` if another writer creates the destination before publication.

For `bundle-typed-v2`, supply the primary path and call ID plus one to seven distinct `additionalCallIds` from the same source Session. Each recorded GeoPackage or PNG must declare its CRS. The ordered ZIP contains spatial data or map images, `report.json` and `MANIFEST_SHA256.json`. A separate read-only sandbox run verifies each member, including both JSON documents, before publication. The receipt lists `members` and `manifest`. The archive hash in the verified facts covers the complete manifest and all member bytes.

Host code calls `exportEngineeringDelivery(ctx, settings, { session, host, runId, verifyStep, output, signal })` with the active Session, the workflow service `ctx.gisWorkflowDag`, and the scheduler's `verifyStepReceipt`. The service exports the completed run's receipts for that Session. The exporter checks the linked steps and hashes sealed workspace files, rechecks the run before ZIP creation and after independent readback, and publishes to a new workspace ZIP leaf. The result includes archive and manifest fingerprints, member metadata and byte counts.

The engineering ZIP uses `results/` for data and tables, `maps/` for map images, layouts and atlases, `charts/` for images from the chart producer, and `reports/` for recorded quality reports and `receipt-verification.json`. `manifest.json` binds each ordered member to its category, measured length and SHA-256, and the source path and step receipt digest for workflow files. The verification summary records the run ID, DAG digest and digest of the ordered step receipts. See [receipt verification](src/receipt.ts) for other Host consumers.

Host code calls [exportResearchRoCrate](src/ro-crate.ts) with the same Session, workflow service and scheduler verifier as the engineering export. For a batch run, use `host.exportBatchSummary(session.id, runId)` and pass `batchSummary` with `json` and `csv` rendered by `workflowBatchSummaryJson` and `workflowBatchSummaryCsv`. The ZIP contains `ro-crate-metadata.json` and `receipts/dag-receipts.json`. The descriptor links the archived charts, tables and reports, external datasets, execution steps and environment fingerprints. Host exports include the approved nodes, edges, tools and parameters in `dagDefinition`. Each action’s `params` includes the resolved inputs and output targets. Both documents mask credential fields in manifest rows, inline CSV tables and composite keys, along with absolute local paths. If a historical DAG maps a credential column to an input slot, affected steps expose their binding names with redacted values. For historical receipts without a DAG definition, the archive masks each entire input binding map and describes files from the checked output artifacts and execution-time file evidence. The optional batch summaries mask credential dimensions in both formats. If the exporter redacts a previously recorded step, its digest still identifies the original Host receipt.

The research archive accepts PNG, SVG and PDF from `map.statistics.chart`, CSV, TSV and JSON tables, and light JSON, Markdown and text reports. Heavy datasets stay outside the ZIP, including literal and bound inputs in every scientific decoder filename format. The descriptor labels the recorded SHA-256 and byte count as `recorded-at-execution`. If either is missing, the exporter measures the authorized workspace file, checks any recorded fields and labels the result `measured-at-export`. Directory datasets require a recorded digest and size.

## Model Experience

### Archive receipt

#### What the model sees

Use `gis.delivery.export` with the exact callId and relative path of a successful, versioned GeoPackage or map PNG and a new ZIP leaf. Optionally add validationCallId for the same GeoPackage. Use the recorded call ID alone with the path and destination for a hash-matched `map.produce` PNG. For a thematic `map.export_layout` ZIP, supply both statisticsCallId and styleCallId. The exporter matches the input paths and hashes against the statistics and style receipts and verifies the shared zones GeoPackage. The manifest binds each member to its producer, including `data/zones.gpkg`, `data/zonal-statistics.json` and `map/style.json`. The result returns archive and manifest digests, consumption and packaging checks. Independent QC and scientific validity stay unverified. Native refusal codes guide the workbench retry policy.

#### Token effect

Each call adds paths, digests and counters, including `usage.workerRssKiB` for peak worker memory in KiB. Archive bytes stay in the workspace.

#### KV Cache effect

Appending the receipt preserves the existing prefix. Enabling or disabling the tool changes the tool list in the request.

## Known Limitations and Deferred Work

- The Session tool uses local uncompressed logs within 16 MiB and 20000 events. Unknown producer versions fail closed. Layout receipts require PyQGIS 3.44.12-Solothurn. The exporter checks recorded CRS declarations and file headers. It does not certify spatial accuracy.

- ZIP_STORED members stream in 64 KiB chunks. Typed bundles allow eight sources and legacy modes allow up to four. The manifest is limited to 64 KiB and total overhead to 128 KiB. Publication uses exclusive rename after Session checks. An unknown outcome blocks exports pending reconciliation. Reservations require one process per active Session and do not survive restarts.

- Engineering archives accept PNG, SVG, PDF, GeoPackage, TIFF, GeoJSON, Parquet, CSV, TSV, JSON, Markdown, plain text and XML. Only regular workspace-relative files with distinct paths qualify. The worker checks format structure and verifies the archived bytes. Format checks do not establish cartographic accuracy. The ZIP contains at most 128 workflow files within the same byte and time budgets; the manifest has its own 64 KiB cap. The Host caller supplies the run evidence during export, which has no Session event count or byte limit.

- Research archives allow up to 64 workspace files, 8 MiB per file and 32 MiB for the complete ZIP. The descriptor, receipt list and each optional batch summary are limited to 512 KiB each.
