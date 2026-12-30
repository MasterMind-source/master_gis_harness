---
description: "Check technical map rules from local JSON or a pinned asset registry snapshot."
kind: package-bundle
---

# GIS Map Compliance

English | [中文](README.zh.md)

## Summary

Run technical map checks against a PNG and metadata JSON. Compare dimensions and required metadata against a workspace rule file or a pinned registry rule pack. The precheck always reports legal status as `UNKNOWN`.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`map.compliance_check` accepts a workspace-relative `map` PNG and `metadata` JSON. Supply either the original workspace `rules` file or `rulePack: { packId, file }` with `assetSnapshotDigest`. Set `registryRoot` to the host registry directory. Install and activate a data-only `rule-pack` to obtain its snapshot digest. The host and sandbox verify the same immutable snapshot and JSON bytes. A workflow's snapshot pin must match the request.

A packed file declares `schemaVersion: 1`, `ruleSetId`, optional `ruleSetVersion` and 1–64 rules with unique IDs. A `technical` rule uses `png_dimensions` with integer `expected.width` and `expected.height`, or `metadata_required` with a literal `field`. Failed technical predicates return `FAIL` by default. Set `severity: warn` to return `WARN` instead. A `legal` rule uses `type: human_review`. Rule files contain data only.

Every report and tool result explicitly sets `summary.legalStatus` to `UNKNOWN` and `summary.reviewRequired` to `true`, including when every technical check passes. Statutory decisions and map review approval require separate action by an authorized human reviewer.

Configure host `trustedRoots`, the Linux worker paths and the native resource limits. The writable Session receives a new `compliance-report.json` after readback. The `gis.receipt.v2` result identifies the producer and version and binds technical counts to the checked report SHA-256. A pin or rule validation error leaves the destination untouched. A worker failure supplies a fixed code, phase and reason for the Host to display.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `map.compliance_check`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
