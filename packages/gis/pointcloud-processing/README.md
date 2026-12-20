---
description: "Inclusive Z and intensity filtering for uncompressed LAS through PDAL."
kind: package-bundle
---

# Point cloud processing

English | [中文](README.zh.md)

## Summary

`gis-pointcloud-processing` owns `pointcloud.filter`. The first executable slice applies one inclusive PDAL range to `Z` or `Intensity` in a workspace-relative, uncompressed LAS 1.2 point-format-0 file and creates a new LAS file. Only the PDAL 2.9.3 Release binary is accepted.

## Table of Contents

- [Configuration](#configuration)
- [Input and output](#input-and-output)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Configuration

Mount `cordis.patch.yml` with the host's Cordis profile mechanism. The entry is disabled by default. All limits are mandatory; the runtime caps are 64 MiB input/output, one million points, and 120 seconds per call.

| Field | Requirement |
| --- | --- |
| `python` | Normalized absolute Python executable. |
| `workspaceRoot` | Normalized absolute authorized workspace root. |
| `maxFileBytes` | Integer from 1 through 67,108,864. |
| `maxPoints` | Integer from 1 through 1,000,000. |
| `timeoutMs` | Integer from 1 through 120,000. |

## Input and output

Input and output paths must be relative, normalized, and inside existing workspace directories. Symbolic links, traversal, external links, hard-linked input, existing destinations, compressed files, COPC names, other LAS versions and point formats, VLRs, extra dimensions, malformed record counts, unsupported dimensions, unknown fields and non-finite or reversed bounds are rejected. Input bytes and metadata are checked before publication. The sandbox runner commits the checked output with an exclusive rename.

The managed Linux subprocess uses a bounded filesystem view, a network-disabled seccomp filter, memory/address-space and output-file limits, a fixed environment and a PDAL 2.9.3 range recipe. An unconfirmed exit or publication blocks further calls until the workspace can be inspected. Cancellation or timeout before the commit leaves the destination absent.

The backend reopens its output with PDAL, scans each LAS record, verifies exact retained records, count, coordinate encoding and XYZ bounds, and records input/output SHA-256, size, paths, range parameters, Session/call identity and PDAL binary hash. Engineering QC does not assert that removed points are noise; scientific validation is `UNVERIFIED`.

The result records LAS scale and offset. The coordinate reference system and coordinate unit are null because this LAS profile carries no spatial reference records. The `gis.receipt.v2` facts report retained and removed point counts from the checked records.

## Interaction details

The tool takes one LAS input, one new output path, one dimension, and inclusive lower and upper bounds. It returns input and output hashes, point counts, XYZ bounds, backend identity, the fixed recipe ID, and a LAS read-back QC result. Range filtering changes the point population and does not certify scientific suitability.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `pointcloud.filter`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The input deliberately excludes LAS versions, records, metadata and coordinate reference systems outside the exact supported profile. Filtering is inclusive at both bounds. Statistical and radius filters, downsampling, arbitrary pipelines, URLs, LAZ, COPC, classification and derived surfaces are not registered. PDAL 2.9.3 on Fedora 43 is the only runtime exercised here; distribution licensing closure and scientific applicability remain unverified.
