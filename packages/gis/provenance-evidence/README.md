---
description: "Query bounded native GIS lineage and producer evidence in the current Session."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-provenance-evidence

English | [中文](README.zh.md)

## Summary

Inspect recorded GIS inputs, outputs, parameters, versions and producer QC through `gis.provenance.query`. The optional profile layer reads existing Session events and authorized files. It never writes production files or replaces the Session store. A hash match verifies bytes; independent QC and scientific certification remain unverified.

For a verified vector.reproject identity, the query accepts absolute input and output paths under the exact Session directory. Select artifacts by their recorded path. Symlink and traversal checks still apply.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The optional bundle patch is [cordis.patch.yml](cordis.patch.yml). Existing Tools, Session persistence, fs and workspace-files providers must be present. Resource limits are explicit deployment configuration in that patch. Cross-Session queries are refused before persistence lookup; there is no caller-supplied workspace root. The package is not selected in shipped profiles. The isolated test verifies packed-package discovery, native profile composition and PluginManager inventory; registry installation and live HMR are unverified.

Only reviewed version pairs can bind. Linux SHA-256 reads use pinned regular files, at most 64 KiB per chunk and 256 MiB per file. maxHashBytes covers a query including its subsequent pages (default patch 16 MiB, maximum 512 MiB). Offset zero starts a new query. One live Session shares 1 GiB across queries and plugin reloads. Concurrent queries are refused. timeoutMs defaults to and cannot exceed 120000.

Selectors are `session`, `tool` (exact callId), `artifact` (callId and exact recorded output path, optional hash) and `evidence` (callId and exact returned receipt field, optional hash). Pages use `offset` and `limit`. Supply the returned `revision` on subsequent pages to reject changed producer evidence with `STALE_PAGE`. The query's own durable events do not invalidate that producer-only revision. Every page rechecks authorization. Reused call IDs are ambiguous. Missing or malformed evidence remains unknown.

## Understand the implementation

<details>
<summary>Implementation internals</summary>

The native `tool/call` arguments and `tool/result` message identify the existing producer record. Receipts must match Session, call and tool before file integrity can be checked. Explicit execution state/status fields must all indicate successful completion; failed, nonterminal or unfamiliar states cannot authorize receipt binding or hash verification. Optional state fields may be absent in current successful producer receipts. Producer validationStatus and QC remain separate claims. Secret-key arguments are recursively redacted and sizes are bounded. Path-sensitive argument fields, including input/output/source/report singular and plural families, retain their redaction context through nested objects and arrays; path strings are suppressed before display and only authorized receipt links expose paths. Output includes pointers to original result fields, a digest of the original receipt text, actual recorded versions, authorized file links and separate producer QC assertions. Unsupported receipts do not become verified artifacts. The five design Ref terms remain semantic views, without new public identities or DTOs.

Every linked file is checked through native fs containment and symlink probes, with workspace-files authorization before and after the pinned read. Freshness tokens are checked before, during and after SHA-256 hashing. Changes, missing files, absent hashes and refusal remain explicit. The plugin spawns no process, installs no GIS backend and writes no sidecar log. Successful execution, producer QC, independent QC and scientific certification have separate fields. A producer's `readbackPassed` never becomes independent or scientific PASS.

</details>

## Dev Note

Run the task-owned native gate from the checkout root with `python3 -B -m pytest -p no:cacheprovider -q packages/gis/provenance-evidence/tests/test_gate.py`. Set `GIS_PROVENANCE_EVIDENCE` to a task-owned output directory. The host defaults to this checkout and can be overridden by `GIS_PROVENANCE_HOST`. Set `GIS_BACKEND_PYTHON` if the pytest interpreter lacks GDAL/OGR. The gate uses installed native TypeScript/tsdown tools, packs the plugin, boots an isolated native profile and records fresh schema-clean producer results. See [DEVELOPMENT_REPORT.md](DEVELOPMENT_REPORT.md) for historical execution scope, hashes and cleanup.

Recorded `map.produce` calls contribute their hash-bound visual style and raster inputs and their PNG output. Legacy layout and style receipts remain supported.

## Model Experience

### Evidence query

#### What the model sees

One `gis.provenance.query` Tool returns bounded structured pages with native call/result pointers, redacted parameters, recorded versions, lineage file links and producer assertions. It does not return Session chat or whole Tool result bodies. The query's native result is recorded by the existing loop when invoked there; this plugin never appends a parallel record.

#### Token effect

Output scales with the requested page and configured byte caps. No prompt section or context injection is registered. The packed native acceptance records the exact exported Tool schema as evidence.

#### KV Cache effect

The Tool adds a declaration when this optional bundle is enabled. Queries do not modify an existing request prefix.

## Known Limitations and Deferred Work

- Recognized receipts cover current schema-clean, topology, geometry, overlay, `spatial.relate`, `vector.reproject` and `map.export_layout`, `map.create_style`, and `raster.zonal_statistics`, plus the existing preview adapter's archived buffer/clip/count/inspection names. Topology before/after hashes and multi-input arrays retain their actual source fields. Zonal statistics also projects the exact `zones` GeoPackage link and its recorded hash as an input; it does not reinterpret the report or alter sample values. Style receipts remain visual-only and use the shared schemaVersion 1 contract (finite increasing bounds, ordered classes, distinct printable labels and lowercase unique colors). Other receipts remain unrecognized. Algorithm version is UNKNOWN unless recorded by the producer. Hash matches establish byte integrity of a producer claim, not author authenticity or algorithm correctness. External URLs and cross-Session access are unsupported.

- Session persistence supplies a physical size before open and bounded logical reads afterwards. A backend may decode its complete compressed log during open; the native API has no bounded decoder preflight. The plugin refuses unavailable size metadata and oversized logical results, but does not claim a hard pre-decode memory bound. It holds no projection cache. Missing/inaccessible paths are suppressed; parameters use conservative key and string redaction, which cannot recognize every secret embedded under an innocuous key. Read authorization probes and provider version tokens do not guarantee immunity to a hostile same-user process racing directory replacement. Windows, live HMR, registry installation, the full repository build and scientific validity remain unverified.

<a id="dev-note"></a>
