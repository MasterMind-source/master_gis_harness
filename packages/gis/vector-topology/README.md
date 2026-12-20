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

The [keyless Session scenario](../../../snapshots/sdk/gis-vector-topology/session.v4.jsonl) demonstrates success, refusal when the coverage domain is missing, overlap and gap measurement and a capped bowtie report.

## Understand the implementation

<details>
<summary>Private snapshots and managed runtime</summary>

The Host authorizes paths and pins input files before copying them to an owned private directory. The fixed worker performs supported-schema preflight and complete bounded scans using QGIS/GEOS and immutable OGR input. The adapter joins the managed subprocess, confirms unchanged source hashes and removes only identity-matched private entries. An unconfirmed process or replaced private entry preserves resources for recovery. Cordis scope disposal waits for active execution before releasing its native Tool registration.

The [backend](src/backend.py) owns scientific-rule execution, [engine](src/engine.ts) owns filesystem/process handling, and [native plugin](src/index.ts) owns the model-facing Tool. Known-answer tests use exact planar fixtures; OGR reference checks share the same GEOS family and are not independent scientific certification.

</details>

## Dev Note

None.

## Workflow execution

The topology worker requests one CPU thread. Workflows declare read-only execution, and coverage checks require a domain in the source CRS and units.

## Model Experience

### Read-only topology diagnostics

#### What the model sees

The model sees `vector.topology.validate` with explicit source, layer, fixed versioned rules, optional coverage domain and issue cap. Results carry bounded diagnostic locations, planar areas, exact totals, full scan evidence, runtime versions, source hashes and execution identities. The plugin adds no prompt section or extra model request. Use a projected coverage domain and check deployed limits first. Up to 100000 features, 128 MiB combined input, 128 MiB report, one million vertices, one million unique indexed envelope pairs, and 1000 issue samples are supported. Shared edges count toward the pair budget. Only positive-area intersections are errors. Spatial batches are dissolved together before the domain difference. A dense candidate set stops execution. Distinguish truncated or blocked diagnostics from complete coverage.

#### Token effect

The [Tool definition](src/index.ts) supplies one fixed schema. `maxIssues` bounds issue text; deployment byte limits include the complete report and evidence. Large feature payloads remain outside the conversation.

#### KV Cache effect

Tool schema context stays stable across calls. Paths, hashes, timings, execution identities and issues vary in result messages and affect the conversation suffix. The plugin maintains no independent model cache.

## Known Limitations and Deferred Work

- The configured GIS runtime and supported Linux descriptor semantics are required. Scientific and operational suitability require independent checks on representative data.

- There is no repair, arbitrary expression, remote/VSI input, multi-feature domain or new topology kernel. Exact supported-schema matching deliberately refuses otherwise valid customized GeoPackages. No output layer is written. Partial scans cannot yield a clean pass.
