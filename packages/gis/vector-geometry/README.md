---
description: "Measure, simplify and repair GeoPackage features with source protection, explicit CRS/unit rules and independent readback verification."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-vector-geometry

English | [中文](README.zh.md)

## Summary

Measure polygon area/perimeter or line length, simplify individual geometries, and repair self-intersections into new GeoPackages. Each result includes input/output hashes, per-feature evidence and independent OGR readback QC. Source files remain unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

### Configuration and activation

The native bundle entry in [cordis.patch.yml](cordis.patch.yml) is disabled until the Host supplies the approved runtime and authorization. Install the packed artifact using the existing DSH PluginManager; enable `gis-vector-geometry` with all configuration fields. The packed-artifact tests verify native Cordis mounting/execution/disposal plus a test-only Loader `cordis.yml` process; full PluginManager/profile/HMR installation is unverified.

| Field | Required meaning | Tested example / ceiling |
|---|---|---|
| `python` | Absolute approved Python importing QGIS and osgeo | Pinned Python 3.14.5, QGIS 3.44.12, GDAL 3.11.5, GEOS 3.14.1 |
| `workspaceRoot` | Canonical absolute Host-authorized directory | Session cwd must be inside; no symlink components |
| `maxFileBytes`, `maxOutputBytes` | Independent positive source/output budgets | 16 MiB tested; 64 MiB ceiling each |
| `maxFeatures`, `maxFields` | Positive per-layer limits, output fields included | 1,000 features / 128 fields ceiling |
| `maxVertices`, `maxTotalVertices` | Positive per-feature/per-layer source vertex limits | 100,000 / 200,000 ceilings |
| `maxMemoryBytes` | Child virtual-address-space ceiling, not resident memory | 1536 MiB minimum; 2 GiB tested/ceiling; BLAS/OMP threads fixed to one |
| `timeoutMs` | Whole-call wall deadline | 30,000 tested; 300,000 ceiling |

Runtime availability does not authorize a workspace. Tool calls require the native Session identity and cwd. No tool argument can select a program or backend. See [runtime-requirements.json](runtime-requirements.json) for the Mode B external system-runtime exception, ABI/dependency and license scope. The artifact contains adapter/backend/types/bundle/notices; it does not contain native GIS binaries or an automated runtime installer.

### Operation semantics

Every tool requires `input`, `layer`, and a new `output` path. Paths are Session-relative `.gpkg` files, without URI, traversal, symlink components, hardlinked source files or live SQLite sidecars. Parent directories must exist. Output retains the exact source layer name, attributes, field definitions, FIDs and null states. FIDs must be nonnegative integers within the JSON safe-integer range. Each source layer must be nonempty, homogeneous finite XY, with a defined non-compound CRS. Collections, curves, Z/M, empty/null geometries and mixed types are refused. Supported repair families are Point/MultiPoint, LineString/MultiLineString, Polygon/MultiPolygon; measurement and simplification support lines and polygons.

- `vector.geometry.measure`: explicit unique `measures: ["area", "length"]` or a supported subset, `measurementMode: "planar_projected"`, `unit: "metre"`, and boolean `includePerFeature`. Polygon area is written to `area_m2`; polygon `length` means complete ring perimeter including holes in `perimeter_m`. Lines support only `length` in `length_m`. Existing fields with these names cause refusal. Measurement always writes per-feature fields; `includePerFeature` controls only receipt rows. Totals and units are explicit. Invalid geometry is refused.
- `vector.geometry.simplify`: finite positive `tolerance` in metres, `unit: "metre"` and explicit boolean `preserveTopology`. True calls `QgsTopologyPreservingSimplifier`; false calls `QgsGeometry.simplify`. Both require valid nonempty same-type output, nonincreasing vertex counts, agreement with independent OGR simplification and conservative bidirectional line/boundary containment within tolerance. Per-feature component/hole structure is also checked for true. No cross-feature topology or shared-boundary promise applies.
- `vector.geometry.repair`: `method: "make_valid"` calls QGIS linework MakeValid, never buffer-zero. `onTypeChange: "reject"` requires the original geometry type. `"preserve_multi"` normalizes the whole layer to the corresponding Multi family, including already-valid features, and permits only single-to-corresponding-multi promotion. Any collection, empty result or dimensional collapse fails the entire call. Fresh OGR MakeValid and equality certify each accepted result. Invalid-before and valid-after counts are reported.

Measure/simplify require a projected CRS whose linear unit conversion is exactly metre within 1e-12. Geographic/feet/local/missing/compound CRS are refused; no implicit transformation or geodesic fallback occurs. Repair preserves CRS and XY coordinates through native linework repair; geographic repair reports angular units without pretending to measure metres. Stored axis convention is XY with no transformation. Planar grid values are not ground-distance or geodetic certification.

-----

## Understand the implementation

<details>
<summary>Protection, publication and recovery</summary>

The Host opens source read-only without following links, checks identity/size/time and SHA-256, and creates a private read-only byte copy. Source hashes are checked before and after publication. Fixed subprocess argv consumes bounded JSON; stdout is capped at 768 KiB and stderr at 16 KiB, with wall/CPU/file-size/virtual-memory limits. The child file-size cap is at least 1 MiB for the SQLite scaffold; the requested output budget is checked separately before delivery. A fresh process reopens a delivery copy using read-only OGR and checks every feature's FID, typed attributes/nulls, field schema, CRS, type, finite coordinates and validity. Operation-specific QC includes exact geometry WKB preservation for measurement, independent native oracles, and full-segment tolerance containment for simplification. Inscribed tolerance buffers are conservative and can reject borderline valid results.

Exclusive hardlink publication from the private delivery inode into a pinned output parent is atomic and no-clobber on the same filesystem. This hardlink is an output commit operation; source hardlinks are forbidden. A cross-filesystem destination fails before publication. A changed output parent is refused. Cleanup removes only recorded private inodes after the child exits; unexpected/moved/replaced private entries remain for operator recovery. Cancellation/deadline and plugin disposal abort children and await exit and cleanup; one active call per tool returns `BUSY` for a concurrent same-tool request. Different tools may run concurrently under independent limits.

Stable diagnostic categories include `PATH`, `WORKSPACE`, `INPUT_BUSY`, `INPUT_CHANGED`, `OUTPUT_EXISTS`, `PARAMETER`, `SCHEMA`, `GEOMETRY`, `CRS`, `UNIT`, `LIMIT`, `NOT_READY`, `BUSY`, `CANCELLED`, `TIMEOUT`, `QC`, `CLEANUP_OWNERSHIP`, and `PUBLICATION_UNKNOWN`. Refusal before publication creates no final file. If publication occurred but subsequent verification/cancellation fails, the final file is retained and the error gives its relative path and hash; inspect that receipt before retry. The package does not silently overwrite or delete another writer's output.

</details>

-----

## Further Exploration

See [runtime requirements](runtime-requirements.json), the [source executor](src/engine.ts), [native algorithms and QC](src/backend.py), and [data attribution](tests/data/sources.json).

-----

## Interaction details

The executor reads receipt task/run identities from its Node process environment and explicitly forwards only defined `GIS_TASK_ID` and `GIS_TASK_RUN_ID` identity markers to its backend. Missing receipt identities remain `null`.

The three tool definitions expose fixed structured parameters and structured output schemas. Successful rendered results contain bounded JSON receipts with call/Session/task/run identities, versions, parameters, hashes, QC and per-feature rows; up to 1,000 rows. `includePerFeature: false` reduces measurement response size while preserving output fields. Failure uses native error results rather than success-shaped empty values. No system prompt, model provider, token-accounting or KV-cache behavior is modified. Tool schema/result tokens depend on enabled tools and returned rows.

## Dev Note

<details>
<summary>Verification and release evidence</summary>

Use the same explicit Python for both professional tests and isolated packaging tests:

```sh
<approved-python> -m pytest packages/gis/vector-geometry/tests -q
<approved-python> packages/gis/vector-geometry/test-isolated.py --host <read-only-built-host> --output <task-output>/isolated
```

The isolated script performs package-only strict TypeScript/declaration compilation, ESM bundling, npm packing and extraction, then actual native Cordis `ctx.tools.register`/`ctx.tools.execute` calls from the packed artifact. Tests include analytic rectangles/holes/3–4–5 lines, simplification oracles and deviation negative controls, meaningful invalid bowtie repair (two area-4 triangles), all repair families, source bytes/FIDs/null/binary/Unicode attributes, CRS/unit/dimension/type failures, path protection, overwrite races, busy/cancellation/deadline/disposal and inode-safe cleanup. The public [Natural Earth Luxembourg subset](tests/data/sources.json) exercises all three operations again; independent translated shoelace and segment-length sums validate area/perimeter. It is generalized cartography, not a surveyed truth dataset.

</details>

`vector.buffer` buffers 2D points, lines and polygons in a projected metre CRS. Supply a positive `distance_m` and optionally 1 to 64 `segments` per quadrant (alias `quad_segs`, default 16). The GeoPackage preserves source attributes and feature IDs unless `dissolve` is true, which emits one union feature. The receipt includes input and output hashes, area and expanded extent after independent OGR readback.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `vector.buffer`, `vector.geometry.measure`, `vector.geometry.repair`, `vector.geometry.simplify`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Linux/Fedora x86_64 only; Windows is explicitly refused because descriptor pinning and resource limits have not been ported or verified. Native dependency redistribution and complete transitive legal/ABI review remain unverified; preserve system RPM notices/source obligations when provisioning the approved runtime. This is a bounded Mode B adapter with a documented external-runtime exception, not a self-contained portable binary release. A process timeout plus budgets does not constitute an adversarial OS sandbox. Trusted workspace ownership is still required against arbitrary same-user malicious mutation after the final checks. The package does not freeze source database triggers or execute arbitrary SQL. No Shapely dependency exists. Existing `vector.buffer`, overlay, topology and spatial-join owners are untouched. Formal integration, full profile/PluginManager/HMR, survey/scientific and business certification remain outside the verified package test scope.
