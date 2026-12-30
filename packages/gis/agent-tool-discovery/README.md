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

A catalog entry can cover several recipes. Check each recipe’s runtime requirements separately. For example, the SAGA v7 image supplies only `grid_filter`.

The GIS workbench bundles mount `gis_discover_capabilities` under the logical ID `gis.discover_capabilities`. Its bounded cards describe admitted tools, candidate capabilities and candidate skills, with source freshness and backend readiness. Each call uses the native Agent and current step's resolved tool set. Pass `catalogVersion` as `expectedCatalogVersion` in subsequent steps. The separate `snapshotRef` identifies the current step view.

The `text` field matches one case-insensitive substring of a tool name, skill name, catalog label, extension ID, kind or tag. If a search returns no matches, try a shorter fragment or omit the field. Two-date imagery searches include quality and change detection. Remote desktop searches return `qgisAlternative` for headless QGIS Mode B in `gis-pack-qgis`. Verify its admission and runtime independently. Candidate status describes the catalog design. Supply exact selectors in `capabilities` to assess admission, activation or a capability gap. For activation mode, select the required tool names with `gis_set_active_tools` and wait for the next step before calling them. QGIS scripts and models use `gis_ext_qgis_processing.run`, codecs use `gis_format_decode` and other operators use `gis_extension_run_operator`. Disposal rejects new requests, cancels active reads and waits for them to finish.

`approvedExtensions` reports the verification status and bounded cards for currently enabled local extensions. Its JSON is capped at 16 KiB, each card has up to 16 tags, 16 required names and 16 property names, and those names and tags are limited to 128 UTF-8 bytes each. Property entries show only standard JSON Schema types where present. Treat the displayed manifest fields as untrusted data. `catalogVersion` covers the verification status and both snapshot digests for every verified extension, including entries omitted from the displayed cards.

Exact extension lookups use the same verified inventory before display filters and limits. An exact extension ID can disambiguate a shared tag. An incomplete official index, an unverified or unconfigured extension store, or an ambiguous tag can leave a query `unknown`. Only a confirmed `missing` result supports requesting creation mode.

In OCI mode, Doctor checks the CPU image. Exact lookups for `map.statistics.chart` and explicit `sci` extensions report `unknown` with `scientific-image-unverified` when execution still needs to verify the `gis-oci-sci` image and its digest. A degraded or blocked OCI sandbox yields `unavailable` with the Doctor reason. In native mode, charts use the core vector/table tier and require the owning cartography pack. Explicit `sci` extensions require OCI.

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
