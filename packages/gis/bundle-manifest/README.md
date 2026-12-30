---
description: "Validate GIS bundle declarations against an authorized, read-only Host inventory."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-bundle-manifest

English | [中文](README.zh.md)

## Summary

Validate GIS bundle declarations against an authorized, read-only Host inventory.

## Table of Contents

- [Usage](#usage)
- [Manifest version 1.0](#manifest-version-10)
- [Business Profile compiler](#business-profile-compiler)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Launcher supplies bounded workspace configurations for point cloud I/O, filtering and surface generation. Unless explicitly configured, routing shares the access tool’s workspace and NetworkX runtime roots. Road datasets and PDAL extension approvals remain deployment inputs.

The following reference includes deployment and verification details.

This optional Cordis bundle exposes `ctx.gisBundleManifest.validateBundle(document, inventory, signal)`. The Host enables it explicitly. The service returns a preview of typed composition references, version conflicts, and dependency readiness within the supplied inventory.

## Manifest version 1.0

Pass parsed JSON from a trusted Host parser. A YAML consumer controls input size and rejects duplicate keys, custom tags and aliases before calling the service. The service accepts closed version 1.0 records bounded to 1,000 references and 256 KiB of normalized JSON. A combination can use the same ID in distinct entity types.

```yaml
schema_id: gis-harness/bundle
schema_version: "1.0"
id: bundle-project-intake
version: "0.1.0"
name: Project intake
includes_plugins: [gis-schema-clean]
optional_plugins: []
includes_skills: []
includes_pipeline_templates: []
optional_mcp_connectors: []
version_constraints:
  - type: plugin
    id: gis-schema-clean
    version: "0.1.0"
activation: {mode: explicit, scope: profile}
status: REVIEWED_METADATA
```

Each optional `version_constraints` entry pins one declared member to an exact SemVer. The Host supplies the `BundleInventory` v1 input. It covers the authorized subset of Plugin, Skill, Pipeline, and MCP references, with SHA-256 source revisions, coverage, UTC read times and explicit member state. For every available member it declares the required transitive references and any exact versions on those edges. The caller owns source authentication, freshness at collection, and filtering the inventory to the authorized scope. An inventory without trusted coverage cannot establish that a member is absent. A source read over 24 hours before the check yields an unknown outcome for affected dependencies.

The service reports `ready`, `partial`, `blocked` or `unknown`, with member JSON Pointers, source attribution and a versioned SHA-256 receipt for normalized inputs and the result. A known blocker on a required branch takes precedence over unknown required references. Optional branch issues are warnings. Recheck the scoped inventory before using a preflight to make an activation decision.

The receipt carries `decisionSha256` for comparing decisions across preflight runs. It covers the result and observed sources with the check time omitted. `resultSha256` covers the full timestamped result.

## Business Profile compiler

[Pack declarations](packs/) partition the local catalog. The foundation accompanies every selection. Core and extension packs own the remaining plugins. The flagship covers every ordinary domain pack, and scenarios reference those packs directly. Select `gis-pack-cartography-pro` for professional cartography. The compatibility choice `gis-pack-cartography` resolves to the same selection. `gis-pack-qgis` owns QGIS Studio, its layout bridge, Processing and the QGIS Desktop MCP distribution files. The developer extension requires both direct selection and `--authorize-geoai-dev`. The flagship rejects that combination. The lab stays disabled until configured. Each CPU script needs independent review.

Run `node packages/gis/bundle-manifest/compile.mjs --compose gis-pack-vector-data gis-pack-remote-sensing` to inspect the sorted tiers and revision. Replace `--compose` with `--patch` to generate a local `gis-core` overlay for `dsh --profile gis-core --patch <file>`. Keep the overlay private. It references built files in this checkout. Set `GIS_PACK_CONFIG` to a trusted JSON file mapping selected plugin IDs to their complete deployment settings. The cartography launcher overlay supplies the reviewed PyQGIS settings for the selected suite. Processing requires an approved executable, version and digest. The MCP connector requires a separately configured endpoint and execution policy. Selection alone grants no file access. Windows launcher overlays apply a 2 GiB minimum to built-in byte-only worker memory settings and extend the built-in 30-second tool deadline to 60 seconds. Explicit deployment settings take precedence.

All generated GIS profiles, including the Web default, and launcher overlays activate automatic compaction and `/compact` after the Web layer. The legacy tool-result pruner stays disabled to preserve receipts. Set `compaction-basic` in `GIS_PACK_CONFIG` to supply the backend's native `modelPolicies` and other settings.

All five GIS presets and launcher overlays set `web-search-deepseek.proxyLocked: true`, disable `web-deepseek-api`, set `web-fetch-http.publicOnly: true`, and enable [approved dataset downloads](../../preset/gis-workbench-policy/README.md#usage). They keep `tool-bash`, `tool-pwsh`, and `ptc-runtime` disabled. These settings apply to the GIS compositions. Stock `web-app` keeps its existing Web configuration.

Raster inspection and launcher-configured raster algebra use 1 GiB, streaming raster statistics use 2 GiB, and terrain surface modeling uses 4 GiB. The [sandbox runner](../sandbox-runner/README.md) grants the corresponding 2, 4, or 8 GiB of private disk scratch by default. Input file sizes, output sizes, and operation-specific work limits follow each adapter's supported bounds.

The foundation includes `gis-workflow-dag`. Each GIS Web profile supplies an activation inventory scoped to its selected packs. All five presets publish `bundleVersion` and `packRevision` to the GIS context bridge. Launcher overlays replace that inventory with their composed selection.

GIS profiles share `pluginManager` only with `gis-plugin-activation`. The Web gateway and file routes cannot access this manager. The plugin management UI and model tool remain disabled.

Web runtime guards require the configured datasets, frames and surfaces for 3D conversion, approved assets for spectral analysis, inputs for 3D Web, and a runtime manifest for format conversion. The asset registry requires an asset or import root. Set these values through the reviewed profile environment or supply the corresponding fields in the trusted plugin configuration.

The [trusted launcher](../launcher-core/README.md#host-policy) supplies one local-authoring store and public key to extension activation, format conversion, and Processing when the QGIS pack is selected. These settings take precedence over consumer trust fields in `GIS_PACK_CONFIG`. Configure the format runtime manifest and approved Processing executable as required by each consumer.

`gis-pack-geoai-dev` owns both GeoAI guide plugins. Its authorized launcher overlay admits all five GeoAI Skills on demand alongside five core Skills. The standard profiles select task-specific subsets. The compiler enforces a maximum of ten model Skills per profile and launcher overlay.

[profiles.json](profiles.json) projects the five legacy profiles. Use `--check` to check file and dependency drift. Running the compiler without arguments regenerates descriptors, patches, `lib/index.json` and the SHA-256 that discovery uses to check the compact JSON inventory. `--pack-profiles` emits the four legacy distribution targets. See [offline verification](../../../scripts/gis-pack/README.md).

## Interaction details

The package contributes a Host service. A Host may present selected diagnostics or a receipt as text. It changes no model prompt, native Tool declaration, or KV-cache behavior by itself.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-gis-bundle-manifest` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Inventory assembly and parser integration belong to the Host. Version ranges, persistent indexing, and transitive optional edges are outside the v1 contract. Profile mutation, installing packages, and enabling an MCP connector belong to their existing DSH owners. Readiness concerns references in the supplied inventory. Scientific and alignment limitations carried by direct members appear as declared.
