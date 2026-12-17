---
description: "Deliver Session artifacts as a bounded, verified local ZIP."
kind: package-bundle
---
# GIS delivery export

English | [中文](README.zh.md)

## Summary

Enable the disabled Cordis patch with native Tools, local subprocess, workspace files, fs, Session persistence and sandbox policy. Set python to an absolute trusted Python executable and workspaceRoot to the exact private, non-nested Session directory. Linux requires procfs and linkable anonymous temporary files. Set maxSourceBytes for combined input and timeoutMs for the entire call. Existing 16 MiB and 30 s settings remain valid. Hard ceilings are 256 MiB per file, 512 MiB per call, 1 GiB per live Session and 120 s. A deployment may lower the limits.

## Model Experience

### Archive receipt

#### What the model sees

Use `gis.delivery.export` with the exact callId and relative path of a successful, versioned GeoPackage or map PNG and a new ZIP leaf. Optionally add validationCallId for the same GeoPackage or both statisticsCallId and styleCallId for the map. A thematic archive binds the recorded zones, report and style in order. The result returns archive and manifest digests, consumption and packaging checks. Independent QC and scientific validity stay unverified.

#### Token effect

Each call adds paths, digests and counters, including `usage.workerRssKiB` for peak worker memory in KiB. Archive bytes stay in the workspace.

#### KV Cache effect

Appending the receipt preserves the existing prefix. Enabling or disabling the tool changes the tool list in the request.

## Known Limitations and Deferred Work

- Version 0.2 reads native event pairs directly. No other GIS tool is required. Deploy Session persistence and bind the exact root before enabling. Unknown producer versions fail closed. Layout receipts require the PyQGIS 3.44.12-Solothurn schema. TIFF export is unavailable. Validation covers headers and bytes, not GIS semantics. Logical logs are limited to 16 MiB and 20000 events. Use uncompressed local logs.

- Sources and ZIP_STORED members stream in 64 KiB chunks. At most four sources, one 64 KiB manifest and 128 KiB total overhead are allowed. Publication uses an anonymous file and an atomic exclusive link. A publication with unknown outcome blocks further exports pending reconciliation. Reservations are local to the active Session in one process. Use a single owner. Cross-process coordination, restart accounting and forced interruption of blocked kernel I/O are outside this contract.
