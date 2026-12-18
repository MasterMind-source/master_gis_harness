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

A tool’s receipt version is the highest audited version for that tool. The package declares the maximum across its tools. A `composite` entry selects an additional single-file worker. It requires a writable Session and sandbox policy, verifies a second read-only run and publishes exclusively. Its `gis.receipt.v2` card binds source and output digests, call identity and reopened measurements.

The GIS plugin catalog is an optional Host-side service. It lists the canonical designs bundled with the package and separately reports package resolution, Loader state and tool visibility. Enable the disabled `gis-plugin-catalog` entry through the DSH profile when a trusted Host consumer needs it.

## Query

`ctx.gisPluginCatalog.listCatalog(query, view)` supports text, primary class, exact category, design status and Loader state. Results sort by canonical ID and return up to 100 items per page. Pass the returned cursor with the same query to continue. A changed filtered snapshot, query or provider instance invalidates the cursor. `getCatalogEntry(id, view)` reads an exact canonical ID. A native caller can pass its actual scope, step tool admission and cancellation signal in `view`.

A resolvable package is present in the Host resolution view. Loader activation and scoped tool visibility are separate observations. When the Host inventory is unavailable, the bundled designs remain searchable and Loader state is unknown. Static tool declarations identify the package that defines each tool. A scoped shadow of a mapped name has unknown attribution. The catalog refreshes observations per query and projects no raw Host diagnostics.

## Dev Note

Run `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py` with the selected registry, then repeat with `--check`. The generator compares each `dshGis` declaration with static tool ownership and emits the catalog and `capabilities.generated.ts`. A receipt version of 0 grants no producer rights. Preview, delivery, read-only dispatch and batch reads require explicit grants. The `./contracts` entry works without activating the inventory service.

## Model Experience

### Host catalog

#### What the model sees

`@deepseek-ai/dsh-gis-plugin-catalog` is a host service. It supplies native Host callers with a read-only catalog view.

#### Token effect

The service adds no tokens on its own.

#### KV Cache effect

Host reads leave the model request prefix unchanged.

## Known Limitations and Deferred Work

- From this package, run `python3 -B scripts/generate-catalog.py` to regenerate the snapshot, or append `--check` to verify it. The generator reads the outer Coordinator pointer, GIS package manifests and static `defineTool` declarations. A standalone checkout can pass the selected registry file as the first argument. The snapshot records the registry digest, SHA-256 baseline of the sorted GIS manifest digests and a digest of static tool names grouped by owner. Internal libraries and directory aliases appear separately from canonical entries. Static declarations do not establish runtime availability, execution authorization or scientific validation.
