---
description: "Read-only projection of GIS designs and native Host inventory."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-plugin-catalog

English | [中文](README.zh.md)

The GIS plugin catalog is an optional Host-side service. It lists the 108 canonical designs bundled with the package and separately reports package resolution, Loader state and tool visibility. Enable the disabled `gis-plugin-catalog` entry through the DSH profile when a trusted Host consumer needs it.

## Query

`ctx.gisPluginCatalog.listCatalog(query, view)` supports text, primary class, exact category, design status and Loader state. Results sort by canonical ID and return up to 100 items per page. Pass the returned cursor with the same query to continue. A changed filtered snapshot, query or provider instance invalidates the cursor. `getCatalogEntry(id, view)` reads an exact canonical ID. A native caller can pass its actual scope, step tool admission and cancellation signal in `view`.

A resolvable package is present in the Host resolution view. Loader activation and scoped tool visibility are separate observations. When the Host inventory is unavailable, the bundled designs remain searchable and Loader state is unknown. Tool ownership is drawn from archived registrations. A scoped shadow of a mapped name has unknown attribution. The catalog refreshes observations per query and projects no raw Host diagnostics.

## Model Experience

### Host catalog

#### What the model sees

None. The service supplies native Host callers with a read-only catalog view.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

The packaged snapshot records the design-registry digest, package baseline and tool-registration evidence digests. Regenerate it with `scripts/generate-catalog.py` using the Coordinator registry and approved native registration reports when those inputs change. The first release covers catalog categories and the tool names in that evidence. Full seven-dimensional tag filtering, file-URL Loader entries, preset-specific Loader rows, Web UI, and activation are outside this slice. A catalog observation carries no execution authorization or scientific validation.
