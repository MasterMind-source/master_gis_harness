---
description: "Discover GIS capabilities within a live Agent step."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-tool-discovery

English | [中文](README.zh.md)

## Summary

Discover GIS capabilities within a live Agent step.

## Table of Contents

- [Model discovery](#model-discovery)
- [Host discovery](#host-discovery)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Model discovery

The GIS workbench bundles mount `gis_discover_capabilities` under the logical ID `gis.discover_capabilities`. Its bounded cards describe admitted tools, candidate capabilities and candidate skills, with source freshness and backend readiness. Each call uses the native Agent and current step's resolved tool set. Pass `catalogVersion` as `expectedCatalogVersion` in subsequent steps. The separate `snapshotRef` identifies the current step view.

The `text` field matches one case-insensitive substring of a tool name, skill name or catalog label. If a search returns no matches, try a shorter fragment or omit the field. Candidate status describes the catalog design. Supply exact selectors in `capabilities` to assess admission, activation or a capability gap. For activation mode, select the required tool names with `gis_set_active_tools` and wait for the next step before calling them. Exact capability queries check the execution tool named by the signed extension type. QGIS scripts and models use `gis_ext_qgis_processing.run`, codecs use `gis_format_decode` and other operators use `gis_extension_run_operator`. An incomplete or inconsistent official index leaves unmatched requests `unknown`. Disposal rejects new requests, cancels active reads and waits for them to finish.

## Host discovery

The optional service patch starts disabled. The Host API `discover(agent, toolSet, request, signal)` intersects the step's admitted definitions with up to 128 labelled tools with up to 16 distinct capability tuples per tool and declaration digest. Each label supplies `name`, `schemaSha256`, `domain`, `capability`, `inputKind` and `outputKind`. Calculate the digest with `toolSchemaSha256` against the native declaration. Query by name, exact facets and input fields. Matching preserves each tuple. Use a tool offset and a limit of 1–20. Call `reverify` with a new admission to check the signed binding and activation. Candidates retain `executable: UNKNOWN`. The Host `expectedSnapshotRef` validates only within the same step. Discovery confers no dispatch grants.

A host GIS route policy filters mapped tools in both discovery views. Route selection changes invalidate discovery references.

Deferred tools remain candidates until activation. Revocation removes them from admitted results.

## Dev Note

None.

## Workflow execution

The workflow declaration in package.json scopes discovery to the current Session tool set and marks the lookup as read-only.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_discover_capabilities`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
