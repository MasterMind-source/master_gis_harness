---
description: "Configure and verify bounded polygon intersection, union, difference and erase with managed QGIS Processing and independent OGR readback."
kind: package-reference
---

# @deepseek-ai/dsh-gis-vector-overlay

English | [中文](README.zh.md)

## Summary

Create new GeoPackages containing polygon intersections, union fragments or A-minus-B remainders. Preserve source attributes, nulls and feature lineage, and receive hashes and independent geometry checks with each successful result. Choose this package for bounded planar overlays of explicit same-CRS datasets. It neither repairs nor reprojects inputs and does not certify scientific or business validity.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Mount the named-export plugin in a Host composition that already supplies native Tools, native tool execution and the existing local subprocess provider. Configure the approved Python/QGIS runtime, workspace authorization, versions, budgets and comparison tolerances explicitly. No backend discovery, provider installation, package download or fallback occurs. The disabled example in [cordis.patch.yml](cordis.patch.yml) is a deployment template; this package does not declare or automatically activate a profile bundle.

### Configuration

All configuration fields are required. This tested Linux example uses the managed system runtime; paths and approved versions remain deployment choices.

```json
{"python":"/usr/bin/python3","qgisPrefix":"/usr","workspaceRoot":"/approved/session/root","qgisVersion":"3.44.12-Solothurn","gdalVersion":"3.11.5","geosVersion":"3.14.1","maxFileBytes":16777216,"maxOutputBytes":16777216,"maxFeatures":1000,"maxFields":64,"maxComparisons":100000,"timeoutMs":30000,"qcAbsoluteAreaTolerance":0,"qcRelativeAreaTolerance":0}
```

`python`, `qgisPrefix` and `workspaceRoot` are absolute paths. A backend version mismatch fails `NOT_READY`. File and output budgets are positive integers with 64 MiB ceilings; feature, field and pairwise-comparison ceilings are 100000, 128 and 1000000. The timeout is 1–300000 ms and covers snapshots, both workers, QC and publication. Byte budgets are checked during bounded snapshots and before publication; they are not filesystem quotas during QGIS/OGR computation. Feature counts and pairwise work are bounded before QC; Processing materializes its result in memory before the output-count check.

The two area tolerances must be explicit, finite and between zero and 1e-6. OGR symmetric-difference area must not exceed absolute tolerance plus relative tolerance × expected area, in square metres for projected inputs or square degrees for geographic inputs. These settings compare engine results; they do not represent measured positional accuracy.

### Tools and data policy

Each Tool accepts exactly `{input, layer, overlay, overlayLayer, output}`, all strings. A is `input`; B is `overlay`. Files must be Session-relative `.gpkg` paths within both the native Session workspace and deployment authorization root. Use an existing parent directory and exact ASCII layer names. For delivery, choose ASCII filenames for the GeoPackage and ZIP. Absolute paths, traversal, symlinks, active SQLite sidecars, unknown parameters and overwrite are refused. Output contains one `overlay` MultiPolygon layer.

| Tool | Polygon result | Attributes |
| --- | --- | --- |
| `vector.overlay.intersection` | A∩B per source pair | A fields; `overlay_`-prefixed B fields |
| `vector.overlay.union` | Pair intersections and side-only remainders | Both sides; absent side null |
| `vector.overlay.difference` | A\B | A fields only |
| `vector.overlay.erase` | A\B | A fields only |

Union preserves source groups and never dissolves across source identities. Multipart pieces belonging to one source group may remain a single record. Overlapping features within A or B retain their per-feature multiplicity; this is not a globally disjoint coverage partition. `source_a_fid` / `source_b_fid` are FID strings; `source_a_row` / `source_b_row` are 1-based iteration rows bound to input hashes. Difference and erase include only A lineage. FIDs are not permanent across file revisions.

A fields keep their names. Retained B fields use `overlay_`. Field identifiers may include Chinese and must start with a letter. Names including prefixes must fit in 63 UTF-8 bytes. Prefix, case-insensitive, FID/geometry or reserved lineage collisions fail rather than rename silently. Scalar strings, integer, int64 and real attributes are supported. Nulls and exact int64 values remain in the GeoPackage, not a JSON attribute dump. Both sources must declare the same two-dimensional EPSG CRS with traditional XY coordinates. Projected CRSs must use metres and geographic CRSs must use degrees. Valid nonempty linear XY Polygon/MultiPolygon features are required; empty layers and legal empty results are supported. Boundary-only contacts yield no polygon. Z/M, curves, invalid or null geometries are refused without repair. Geographic inputs use planar longitude/latitude topology, with no ground area, length or accuracy claim.

### Controlled runtime installation

This III-A release uses an explicit mode-B controlled-system-runtime exception: the tarball contains the adapter and Python worker; matching signed OS packages supply QGIS native Processing, Python bindings, OGR/GPKG, GEOS and PROJ. Operators provision this approved runtime in a managed image; the plugin never installs or upgrades it. The tested Fedora 43 x86_64 installation has QGIS/python3-qgis 3.44.12-1.fc43, GDAL/python3-gdal 3.11.5-1.fc43, GEOS 3.14.1-1.fc43, PROJ 9.6.2-2.fc43 and Python 3.14.5-1.fc43. It is not a self-contained QGIS distribution.

Installed RPM metadata declares QGIS a composite GPL-2.0-or-later/component license set, GDAL MIT, GEOS LGPL-2.1-only, PROJ MIT and Python Python-2.0.1. Preserve the distribution notices and meet source/relinking obligations when redistributing an image. Complete transitive license and ABI closure is UNVERIFIED; these metadata facts are not legal approval.

-----

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Native execution, publication and recovery</summary>

Call `ctx.tools.execute({calls:[{type:'tool-call',id,name,arguments:JSON.stringify(args)}],agent,signal})`. The agent supplies the native Session cwd and identity. Read `results[0].result.isError` before `.value`; success rendering is JSON text. Stable `[CODE]` exceptions are rendered by the existing native pipeline. This plugin owns only four `vector.overlay.*` registrations; existing `vector.clip` ownership and behavior are unchanged.

One operation runs per instance; simultaneous calls fail `BUSY`. Cordis effects own the registrations and engine disposal. Fiber disposal removes Tools, aborts work and awaits managed child exit and cleanup. The existing subprocess provider remains Host-owned. Private Qt/XDG/QGIS paths and disabled PROJ networking avoid global profile/cache writes. Unknown runtime files, replaced inodes or moved directories are preserved, never recursively swept.

Pinned read-only source snapshots feed fixed QGIS native algorithms. OGR independently checks every output geometry, CRS, attribute, null and source group against its own Intersection/Difference/Union results. A second process checks the exact delivery copy; original input hashes are checked again before and after publication. A hard link into a pinned destination directory atomically refuses existing paths. Receipts retain task/run/Session/call identities, parameters, runtime/helper versions, source/output hashes, policy and QC. See [engine.ts](src/engine.ts) and [backend.py](src/backend.py).

Ordinary failures publish nothing. `CLEANUP_OWNERSHIP` preserves staging when ownership is uncertain; inspect the private path before recovery. Abrupt termination during native computation may preserve partial runtime files rather than claim cleanup. `PUBLICATION_UNKNOWN` retains the destination and expected hash for manual inspection; never automatically retry, overwrite or delete it. This local filesystem defense is not a sandbox against a hostile same-UID writer.

</details>

### Verification

Set `GIS_PYTEST_PYTHON` to an interpreter with pytest installed. Run `"$GIS_PYTEST_PYTHON" -B -m pytest -p no:cacheprovider -q packages/gis/vector-overlay/tests` in the task environment. The pytest interpreter invokes `/usr/bin/python3` for QGIS/OGR. `tests/test-isolated.py --host <built-DSH-root> --output <output-directory>` performs strict package compilation, the real package-local tsdown build, post-build typechecking, npm packing, extraction and native/Loader execution against read-only built Host peers. Build and test instances remain task-local; shared artifacts and lockfiles are unchanged.

The authored [SDK scenario](../../../snapshots/sdk/gis-vector-overlay/snapshot.yml) starts the real `dsh --profile sdk-minimal` process with scenario-only patches and replays its persisted Session without API credentials. It checks all four Tool registrations, executes intersection then union, compares the complete workspace, and independently checks exact OGR geometries, schema, int64/null attributes and lineage. Before comparison, original output hashes and SQLite integrity are verified; only comparison copies stabilize the GeoPackage timestamp and paired SQLite transaction counters. Actual Session/output files are unchanged.

Run `"$GIS_PYTEST_PYTHON" -B packages/gis/vector-overlay/tests/test-session-replay.py --host <built-DSH-root> --output <output-directory>` to build/pack the adapter, replay that Session and check corpus ownership/fixed points using task-owned dependency links. This Linux-only test requires the exact managed runtime above and existing built Host dependencies; it does not download dependencies. The runner removes its temporary dependency projection and retains logs, hashes, tarball and generated package-local `lib/` for inspection.

-----

<a id="further-exploration"></a>

## Further Exploration

See [native Tools](../../../docs/subsystems/tools.md), [architecture](../../../docs/architecture.md), and the [package tests](tests/native.test.mjs) for execution ownership and reproducible examples.

-----

<a id="model-experience"></a>

## Dev Note

<details>
<summary>Maintainer verification scope</summary>

Synthetic polygons and attributes used for package checks are available under CC0.

</details>

## Workflow execution

The overlay worker requests one CPU thread. Workflow inputs share the same CRS and coordinate units, which the declarations carry through to the output.

## Model Experience

### Polygon overlay Tools

#### What the model sees

The model sees four `vector.overlay.*` Tools with five string parameters and compact JSON receipts. Complete geometry and attribute tables remain in GeoPackages; no prompt section or model request is added.

#### Token effect

Tool schema context is fixed by [schema.ts](src/schema.ts) and the four descriptions. Results are bounded by stdout/receipt limits and contain dataset paths and hashes rather than feature payloads.

#### KV Cache effect

Tool schemas remain stable across calls. Parameters, paths, hashes and execution identities vary in tool results and can change the cached conversation suffix; the plugin adds no independent cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Linux descriptor and hard-link semantics are required; Windows and macOS are UNVERIFIED. The approved QGIS system runtime is an explicit deployment prerequisite.
- Checks cover exact synthetic geometries. Scientific and operational suitability require independent checks on representative data.
- No repair, reprojection, arbitrary Processing, other CRS, Z/M/curves, points/lines, date/binary/list fields, measurements or topology-rule validation is provided. Geographic antimeridian and spherical topology are outside this planar API.
- Pairwise QC and in-memory Processing bound practical data scale. Resource settings do not establish kernel memory/CPU/disk quotas. Repository-wide integration gates remain separate from the package tests.

<a id="dev-note"></a>
