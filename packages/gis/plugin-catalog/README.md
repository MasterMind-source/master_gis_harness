---
description: "Read-only projection of GIS designs and native Host inventory."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-plugin-catalog

English | [中文](README.zh.md)

## Summary

Read-only projection of GIS designs and native Host inventory.

## Table of Contents

- [Usage](#usage)
- [Query](#query)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

A composite request accepts only `composite.inputs`, `composite.output` and `composite.options`. The model and executor share any additional recipe constraints declared through `recipeSchema`. An invalid request includes the owning tool’s input and output guidance.

The `nativeFacts` export binds supported native measurements to the rendered result and workbench invocation. `matchesReceiptV2` checks that binding and the formatted card. A card grants no preview or delivery permission. The GeoAI card binds the manifest file count to its readback and invocation. Script metrics remain untrusted. Cartography cards recompute measurements from published symbol, classification, style, layout, labeling and atlas metadata. For either semantic QA winner, the catalog verifies the manifest digest and byte count, selected measurements and complete file identities against the requested files. Print layouts require both PNG and QPT. Each atlas page requires every requested format. Compliance cards count technical findings and preserve the legal review status.

Only `map.produce_cartography` has a `layoutDelivery` grant. For `single-v1`, `verifiedCartographyLayout` checks the invoking Session, call, requested path and published `production.json` bytes. The raw worker manifest must match the complete receipt manifest. With `selectedBundle`, the Host serialization must also match the recorded size and SHA-256. The caller must check the unique sibling `layout.png` against the returned size and digest and verify its PNG signature before publication. The grant excludes the manifest and every other file.

Schema validation cards bind the source digest, checked feature count and pass or fail result. Buffer cards report the reopened feature count and sum of feature areas in square metres. Overlapping areas count once per output feature.

Native analytical cards report IDW coverage, adjacency counts, global Moran’s I and its permutation p-value, regression metrics, temporal support, track segments and network summaries. Zonal statistics cards count zone and band rows. Statistical chart cards count plotted observations. Workbench identity binds each card to a single call. The source’s scientific verification status stays unchanged.

Remote sensing cards check the native recipe and call identity. The radar and thermal cards require gamma-zero backscatter and surface temperature respectively. Landsat metadata cards check input and receipt digests and report declared grid dimensions. Label agreement cards report only counts when no pixels pair. Detection counts retained red-band template matches at a fixed scale. These counts convey no class or confidence estimate.

Thematic cards check the result schema, native status where present and scientific scope. Recipes with embedded call IDs must match the dispatch. CEMS counts include invalid polygons and report them separately. The NDVI mask measures exploratory vegetation cover only.

GRASS, SAGA, Whitebox and OTB cards report valid cells before and after filtering. GeoPackage and PostGIS cards count returned rows after the limit. PostGIS also counts the points checked against the approved dataset. Each card requires matching call identifiers, native QC and artifact digests. Scientific validation remains unverified.

Photo cards report metadata intake, pose registration counts, pair matches and georeferenced mosaic coverage. MVS preparation, CPU COLMAP matching and ODM dataset inspection cover only those stages. These counts establish neither dense reconstruction nor survey accuracy.

The workbench uses native measurements for 3D distance, mesh counts, scene layers, tile bounds, time-specific states, LAS elevations, GEOID18 heights, observation counts, leveling residuals, setout distances and GPS solutions. Heights retain their sign. A native leveling card remains distinct from the composite closure receipt.

A tool’s receipt version is the highest audited version for that tool. The generator checks each `native-v2` declaration against the reviewed tool, owner, version and artifact kind. This profile grants no preview or delivery access. The package declares the maximum across its tools. A `composite` entry selects an additional single-file worker. It requires a writable Session and sandbox policy, verifies a second read-only run and publishes exclusively. Its `gis.receipt.v2` card binds source and output digests, call identity and reopened measurements.

The GIS plugin catalog is an optional Host-side service. It lists the canonical designs bundled with the package and separately reports package resolution, Loader state and tool visibility. Enable the disabled `gis-plugin-catalog` entry through the DSH profile when a trusted Host consumer needs it.

Catalog generation audits package workflow declarations against exact static tool ownership and emits declared non-training budgets. The `./contracts` entry checks native v2 cards against their readback fields and invocation identity. Some native formats require separate readback bytes for full verification. Typed ZIP receipts also validate member source identity, CRS and manifest digests. The catalog validates receipt consistency. Callers reauthorize file access and check the actual bytes before reuse.

Host consumers pass the authorized workflow receipt bundle and the scheduler’s `verifyStepReceipt` to `extractDagStepFacts` from `./contracts`. The reader requires a completed run and validates every receipt and parent link in execution order. It retains the original step payload and binds derived measurements to its receipt digest. The Host establishes membership against the approved graph. File consumers verify current bytes separately. The verified bundle retains a detached copy of the Host’s optional `dagDefinition` for research exports. The workflow compiler, scheduler and research exporter use the same credential column name rule from `./contracts`. The scheduler and research exporter share redaction for composite keys and annotated bindings. Workflow logs and comparisons use `redactWorkflowText` to mask paths and inline credentials in measurement labels. The scientific decoder and research exporter share the filename format lookup.

## Query

`ctx.gisPluginCatalog.listCatalog(query, view)` supports text, primary class, exact category, design status and Loader state. Results sort by canonical ID and return up to 100 items per page. Pass the returned cursor with the same query to continue. A changed filtered snapshot, query or provider instance invalidates the cursor. `getCatalogEntry(id, view)` reads an exact canonical ID. A native caller can pass its actual scope, step tool admission and cancellation signal in `view`.

A resolvable package is present in the Host resolution view. Loader activation and scoped tool visibility are separate observations. When the Host inventory is unavailable, the bundled designs remain searchable and Loader state is unknown. Static tool declarations identify the package that defines each tool. A scoped shadow of a mapped name has unknown attribution. The catalog refreshes observations per query and projects no raw Host diagnostics.

## Dev Note

Run `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py`, then repeat with `--check`. The generator compares each `dshGis` declaration with static tool ownership and emits the catalog and `capabilities.generated.ts`. A receipt version of 0 grants no producer rights. Preview, delivery, read-only dispatch and batch reads require explicit grants. The `./contracts` entry works without activating the inventory service.

The active `gis-workflow-dag` slot owns nine `gis.workflow.*` operations. Its state receipts bind the accepted or refused operation and any reported revision to the audited scheduler readback. Workflow asset mutation receipts bind `beforeSnapshotDigest` and `afterSnapshotDigest` to the readback hash.

The generator also checks the [reviewed workflow contracts](scripts/workflow_contracts.py) against the full static tool inventory of their owners and emits the lookup table consumed by [GIS agent planning](../agent-planning/README.md#compile-a-workflow). For snapshot dispatch tools, it reads names from Cordis tool definitions and checks them against the reviewed owner and base workflow port. Signed extension descriptors supply extension-specific semantics. Review changes to tool names, ports, side effects and scope together with the affected contract version.

GeoAI planning tools have explicit read-only grants and produce no artifact receipts. The CPU script tool alone uses the GeoAI manifest receipt and requires independent authorization for each invocation. Workflow declarations in a shared package cover every tool of each canonical owner that declares them.

## Model Experience

### Host catalog

#### What the model sees

`@deepseek-ai/dsh-gis-plugin-catalog` is a host service. It supplies native Host callers with a read-only catalog view.

#### Token effect

The service adds no tokens on its own.

#### KV Cache effect

Host reads leave the model request prefix unchanged.

## Known Limitations and Deferred Work

- The generator pins the baseline in [catalog-baseline.json](catalog-baseline.json) and reads staged registrations from [v8-extensions.json](v8-extensions.json). To activate a slot, add its design name, category, subtype and design status, then register its capabilities in the owning manifest. A package root declares `dshGis`. Shared packages declare `dshGisExtensions` keyed by canonical ID and name the built export with `entrypoint`. Optional `skills` list existing bundled Skill directories. Profiles control Skill admission. The registry digest covers the pinned baseline, and package and tool digests cover the audited inventory.
