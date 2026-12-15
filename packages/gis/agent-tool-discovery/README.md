---
description: "Discover GIS capabilities within a live Agent step."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-agent-tool-discovery

English | [中文](README.zh.md)

## Model discovery

The GIS workbench bundles mount `gis_discover_capabilities` under the logical ID `gis.discover_capabilities`. Its bounded cards describe admitted tools, candidate capabilities and candidate skills, with source freshness and backend readiness. Each call uses the native Agent and current step's resolved tool set. Pass `catalogVersion` as `expectedCatalogVersion` in subsequent steps. The separate `snapshotRef` identifies the current step view.

## Host discovery

The optional service patch starts disabled. The Host API `discover(agent, toolSet, request, signal)` intersects the step's admitted definitions with up to 128 configured labels. Each label supplies `name`, `schemaSha256`, `domain`, `capability`, `inputKind` and `outputKind`. Calculate the digest with `toolSchemaSha256` against the native declaration. Query by name, exact facets and input fields. The existing Host `expectedSnapshotRef` validates only within the same step. Discovery confers no dispatch grants.

A host GIS route policy filters mapped tools in both discovery views. Route selection changes invalidate discovery references.
