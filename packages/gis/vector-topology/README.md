---
description: "Configure and verify bounded read-only topology-v1 diagnostics using the controlled Linux QGIS, OGR and GEOS runtime."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-vector-topology

English | [中文](README.zh.md)

## Summary

Diagnose geometry validity, polygon self-intersections, overlaps and gaps without changing input data. Coverage rules require an explicit valid polygon domain in the source projected CRS. Each successful execution returns bounded issues, exact totals, full-scan status, input hashes and runtime evidence. These checks establish the selected rules' results, not scientific or business suitability.

## Table of Contents

- [Use this package](#use-this-package)
- [SQLite supported profile](#sqlite-supported-profile)
- [Reproduce verification](#reproduce-verification)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Mount the native plugin through a deployment-owned Cordis patch, following [the SDK scenario](../../../snapshots/sdk/gis-vector-topology/cordis.yml). The optional bundle entry in `cordis.patch.yml` is disabled until the operator supplies configuration. Full PluginManager installation, removal and HMR are unverified; the isolation check below verifies npm tar installation, Loader activation and native execution.

Configure absolute `python` and canonical authorized `workspaceRoot`, plus positive `maxFileBytes`, `maxOutputBytes`, `maxFeatures`, `maxPairs`, `maxVertices`, `maxIssues`, and `timeoutMs` caps. Session workspaces must be inside the deployment root. Inputs are Session-relative `.gpkg` files with explicit layer names; symlinks, traversal, URIs, live SQLite sidecars and source changes during execution are refused. The sole Tool is `vector.topology.validate`; there is no repair, shell or arbitrary SQL interface.

Select unique rules from `geometry_validity`, `self_intersection`, `must_not_overlap`, and `must_not_have_gaps`, with `ruleSetVersion: topology-v1` and a positive `maxIssues` within the deployment cap. Both coverage rules require `domain: {input, layer}` containing exactly one valid XY polygon in the same projected CRS. Every source polygon must be contained by that domain. Areas use native planar CRS units squared. Polygon self-intersection uses GEOS validity diagnostics; a non-simple line is not automatically an invalid polygon. Missing or unsupported CRS, curves, Z/M and nonfinite coordinates are refused; there is no snapping or reprojection.

An execution can succeed while validation fails. Invalid features block coverage completeness, and issue truncation produces `incomplete` and clears scanComplete even when featureScanComplete is true. Exact totals and rule states remain available. Budgets limit complete scans; sampling never establishes a pass. Input FIDs are scoped to the recorded SHA-256.

### Deployment and license boundary

This package requires the explicitly configured preinstalled Linux distro Python with QGIS and GDAL bindings. The verified runtime is Python 3.14.5, QGIS 3.44.12-Solothurn, GDAL 3.11.5 and GEOS 3.14.1, with Node 24.18.0 and DSH 0.2.2-rc.1. Runtime absence returns `BACKEND_UNAVAILABLE`; there is no runtime discovery, alternate engine or native CLI fallback. Input/output/time caps do not impose kernel memory or CPU quotas.

The npm package contains MIT-licensed adapter code, the fixed private worker and supported-schema templates. It does not bundle QGIS, OGR, GEOS, drivers or PROJ resources. QGIS is GPL-2.0-or-later, GDAL has MIT-style and additional license entries, and GEOS is LGPL-2.1-or-later. Exact installed build/transitive license inventory, redistribution obligations, portable dependency closure and Windows distribution remain unverified. This is a controlled preinstalled-runtime deployment, not a self-contained GIS distribution.

## SQLite supported profile

Preflight reads an immutable private copy with extension loading disabled and `trusted_schema=OFF`, before GDAL opens it. [gpkg-schema.json](src/gpkg-schema.json) pins exact `sqlite_schema.sql` templates observed from stock GDAL 3.11.5 creation and QGIS 3.44.12 export. Matching prefixes never authorize an object. Unsupported profiles fail with `FORMAT`; equivalent SQL spelled differently can also be refused.

Supported files contain only declared feature tables, canonical `gpkg_spatial_ref_sys`, `gpkg_contents`, `gpkg_geometry_columns`, optional stock tile metadata, `gpkg_ogr_contents`, `gpkg_extensions`, `sqlite_sequence`, and declared RTree objects. Feature tables use simple identifiers, one integer autoincrement FID, a declared linear geometry column, and plain nullable attributes without custom defaults or constraints. Attributes may use the supported GDAL TEXT, INTEGER, REAL, BOOLEAN, DATE, DATETIME or BLOB declarations. Additional tables, explicit/custom indexes, views, generated columns, custom constraints/defaults and other metadata extensions are refused.

Each virtual table must have the exact `USING rtree(id, minx, maxx, miny, maxy)` DDL for a geometry column declared in `gpkg_geometry_columns` and `gpkg_extensions`. Its three canonical shadow tables must exist with exact DDL. Only the standard `gpkg_rtree_index` extension definition and write-only scope are accepted. An FTS5 table called `rtree_untrusted`, an undeclared RTree, or a virtual table replacing an ordinary feature table is refused.

Every trigger must match its complete supported DDL, exact name and owning table: stock tile-matrix constraints, OGR feature-count maintenance, or declared geometry-column RTree maintenance. Unknown triggers, including `trigger_untrusted` and innocuous names, are refused. Reusing a canonical trigger name with a different body is also refused. Spatial indexes may be absent; existing canonical triggers need not be present for read-only checks. Other GDAL versions and customized QGIS schemas require separately reviewed profiles rather than broader prefix allowances.

## Reproduce verification

Run from the assigned candidate worktree under the coordinator's existing `GIS_TASK_ID`, `GIS_TASK_WORKTREE`, `GIS_TASK_RUN_ID`, `GIS_TASK_OUTPUT` and `TMPDIR` environment. The commands require the read-only formal host's existing dependencies and the approved `/usr/bin/python3`; they do not install another runtime. Set `GIS_BUILT_HOST` to the absolute path of that built checkout and `PYTHONPATH` to a pytest installation compatible with the approved Python if pytest is unavailable on its default module path. Keep pytest and npm caches in task-owned output.

```sh
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B -m pytest -q -o cache_dir="$GIS_TASK_OUTPUT/dev06-pytest-cache" packages/gis/vector-topology/tests
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B packages/gis/vector-topology/test-isolated.py --host "$GIS_BUILT_HOST" --output "$GIS_TASK_OUTPUT"
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B packages/gis/vector-topology/tests/test-session-replay.py --host "$GIS_BUILT_HOST" --output "$GIS_TASK_OUTPUT/dev06-gate-session"
```

`test-isolated.py` creates a task-owned package copy, type-checks declarations, and runs the package's normal `tsdown.config.ts`, including worker/schema copies. It packs the result and executes `npm install --offline --ignore-scripts` on that actual tarball in a separate instance. Existing host peers are linked read-only; the installed topology package is a real directory, not a source link. Eleven native tests exercise schema registration, Loader activation, actual execution, hostile SQLite schemas, cancellation, timeout and disposal. Success removes only that owned instance; failures retain it and its logs. `topology-isolated.json` records exact commands, source hashes, host revision and artifact SHA-256. Neither generated `lib` nor `node_modules` belongs in Git.

The Session helper runs that build/install check, stages only the packed topology `lib`, and creates a temporary read-only dependency projection. It then invokes the standard Vitest SDK lane filtered to `gis-vector-topology`, followed by `scripts/session-snapshot-corpus.corpus.ts`. Each invocation creates a unique evidence subdirectory and removes its dependency projection after child completion. No other snapshot is refreshed. Logs and `session-replay-results.json` contain the actual commands and source/fixture hashes.

The committed [Session scenario](../../../snapshots/sdk/gis-vector-topology/session.v4.jsonl) was harvested from the shipped `dsh --profile sdk-minimal` CLI through the public SDK with authored keyless model chunks. Replay derives model responses and the task from that canonical native Session. The scenario checks a positive result, exact no-domain refusal, overlap area 3 and gap area 29 from rectangle arithmetic, and a capped bowtie report. It validates real Session/call relationships, exact sole topology registration, immutable pinned inputs, rule version, scan counts, QC limitations and truncation. Only comparison-copy receipt timestamps and the existing harness's typed runtime identities are normalized; scientific flags, hashes, errors and measurements remain exact. `TOPOLOGY_REFRESH=1` explicitly refreshes this scenario through the same helper; review fixture differences before committing.

## Understand the implementation

<details>
<summary>Private snapshots and managed runtime</summary>

The Host authorizes paths and pins input files before copying them to an owned private directory. The fixed worker performs supported-schema preflight and complete bounded scans using QGIS/GEOS and immutable OGR input. The adapter joins the managed subprocess, confirms unchanged source hashes and removes only identity-matched private entries. An unconfirmed process or replaced private entry preserves resources for recovery. Cordis scope disposal waits for active execution before releasing its native Tool registration.

The [backend](src/backend.py) owns scientific-rule execution, [engine](src/engine.ts) owns filesystem/process handling, and [native plugin](src/index.ts) owns the model-facing Tool. Known-answer tests use exact planar fixtures; OGR reference checks share the same GEOS family and are not independent scientific certification.

</details>

## Dev Note

None.

## Model Experience

### Read-only topology diagnostics

#### What the model sees

The model sees `vector.topology.validate` with explicit source, layer, fixed versioned rules, optional coverage domain and issue cap. Results carry bounded diagnostic locations, planar areas, exact totals, full scan evidence, runtime versions, source hashes and execution identities. The plugin adds no prompt section or extra model request. Use a projected coverage domain and check deployed limits first. Up to 100000 features, 128 MiB combined input, 128 MiB report, one million vertices, one million unique indexed envelope pairs, and 1000 issue samples are supported. Shared edges count toward the pair budget. Only positive-area intersections are errors. Spatial batches are dissolved together before the domain difference. A dense candidate set stops execution. Distinguish truncated or blocked diagnostics from complete coverage.

#### Token effect

The [Tool definition](src/index.ts) supplies one fixed schema. `maxIssues` bounds issue text; deployment byte limits include the complete report and evidence. Large feature payloads remain outside the conversation.

#### KV Cache effect

Tool schema context stays stable across calls. Paths, hashes, timings, execution identities and issues vary in result messages and affect the conversation suffix. The plugin maintains no independent model cache.

## Known Limitations and Deferred Work

- Linux descriptor semantics and the explicit preinstalled GIS runtime are required. Windows/macOS, portable runtime/license closure, full PluginManager installation/removal/HMR, real D2/D3 data, and scientific/business suitability remain unverified. This candidate's scoped builds and tests do not replace repository integration gates.

- There is no repair, arbitrary expression, remote/VSI input, multi-feature domain or new topology kernel. Exact supported-schema matching deliberately refuses otherwise valid customized GeoPackages. No output layer is written. Partial scans cannot yield a clean pass.
