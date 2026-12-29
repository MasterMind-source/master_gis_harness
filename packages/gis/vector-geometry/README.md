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
| `maxFeatures`, `maxFields` | Positive per-layer limits, output fields included | 20,000 features / 128 fields ceiling |
| `maxVertices`, `maxTotalVertices` | Per-feature and per-layer vertex limits for both input and output | 100,000 / 2,000,000 ceilings |
| `maxMemoryBytes` | Child virtual-address-space ceiling, not resident memory | 1536 MiB minimum; 2 GiB tested/ceiling; BLAS/OMP threads fixed to one |
| `timeoutMs` | Whole-call wall deadline | 30,000 tested; 300,000 ceiling |

Runtime availability does not authorize a workspace. Tool calls require the native Session identity and cwd. No tool argument can select a program or backend. See [runtime-requirements.json](runtime-requirements.json) for external system runtime requirements, ABI dependencies, and license scope. The artifact contains the adapter, backend, types, bundle, and notices. Provision the native GIS binaries separately.

### Operation semantics

Every tool requires `input`, `layer`, and a new `output` path. Paths are Session-relative `.gpkg` files, without URI, traversal, symlink components, hardlinked source files or unstable database revisions. Parent directories must exist. Output retains the exact source layer name, attributes, field definitions, FIDs and null states. FIDs must be nonnegative integers within the JSON safe-integer range. Each source layer must be nonempty with finite XY coordinates and a defined non-compound CRS. Each layer requires a single concrete geometry type except for the repair policy below. The tools refuse collections, curves, Z/M, empty and null geometries. Measurement and simplification support lines and polygons.

- `vector.geometry.measure`: explicit unique `measures: ["area", "length"]` or a supported subset, `measurementMode: "planar_projected"`, `unit: "metre"`, and boolean `includePerFeature`. Polygon area is written to `area_m2`; polygon `length` means complete ring perimeter including holes in `perimeter_m`. Lines support only `length` in `length_m`. Existing fields with these names cause refusal. Measurement always writes per-feature fields; `includePerFeature` controls only receipt rows. Totals and units are explicit. Invalid geometry is refused.
- `vector.geometry.simplify`: finite positive `tolerance` in metres, `unit: "metre"` and explicit boolean `preserveTopology`. True calls `QgsTopologyPreservingSimplifier`; false calls `QgsGeometry.simplify`. Both require valid nonempty same-type output, nonincreasing vertex counts, agreement with independent OGR simplification and conservative bidirectional line/boundary containment within tolerance. Per-feature component/hole structure is also checked for true. No cross-feature topology or shared-boundary promise applies.
- `vector.geometry.repair` calls QGIS linework MakeValid with `method: "make_valid"`. `onTypeChange: "reject"` requires the original concrete geometry type. `"preserve_multi"` also accepts layers declared as `GEOMETRY` when all features belong to one family (Point/MultiPoint, LineString/MultiLineString, or Polygon/MultiPolygon). It writes a concrete Multi layer and promotes single parts, including already-valid features. Different families and source `GeometryCollection` values produce `HETEROGENEOUS_GEOMETRY` before writing. A collection, empty result or dimensional collapse fails the call. Fresh OGR MakeValid and equality certify each result. Per-feature receipt rows report the original type. The receipt includes validity counts before and after repair.

Measure/simplify require a projected CRS whose linear unit conversion is exactly metre within 1e-12. Geographic/feet/local/missing/compound CRS are refused; no implicit transformation or geodesic fallback occurs. Repair preserves CRS and XY coordinates through native linework repair; geographic repair reports angular units without pretending to measure metres. Stored axis convention is XY with no transformation. Planar grid values are not ground-distance or geodetic certification.

-----

## Understand the implementation

<details>
<summary>Protection, publication and recovery</summary>

The [shared runner](../sandbox-runner/README.md) creates an online SQLite backup, verifies input hashes and caps stdout at 768 KiB. A fresh process reopens the staged output using read-only OGR and checks every feature's FID, typed attributes/nulls, field schema, CRS, type, finite coordinates and validity. Operation-specific QC includes exact geometry WKB preservation for measurement, independent native oracles, and full-segment tolerance containment for simplification. Area readback uses a relative tolerance of 1e-12 and an absolute tolerance of 1e-6 m² to account for floating-point differences at projected coordinates. Inscribed tolerance buffers are conservative and can reject borderline valid results.

The runner publishes by exclusive same-volume rename. Cancellation/deadline and plugin disposal abort children and await exit and cleanup; one active call per tool returns `BUSY` for a concurrent same-tool request. Different tools may run concurrently under independent limits.

The vector worker reports closed sandbox diagnostics with a code, phase and reason. Invalid operation parameters return `INVALID_INPUT`. Dataset checks distinguish `CRS_MISSING`, `CRS_GEOGRAPHIC_UNSUPPORTED`, `UNSUPPORTED_CRS`, `UNSUPPORTED_GEOMETRY` and `INVALID_GEOMETRY`. The Host reports `INPUT_BUSY` for SQLite contention or unpaired sidecars and `RESOURCE_BUSY` for insufficient broker capacity. Refusal before publication creates no final file. Inspect the destination before retrying any uncertain publication. The package preserves other writers' outputs.

</details>

-----

## Further Exploration

See [runtime requirements](runtime-requirements.json), the [source executor](src/engine.ts), [native algorithms and QC](src/backend.py), and [data attribution](tests/data/sources.json).

-----

## Interaction details

The three tool definitions expose fixed structured parameters and structured output schemas. Successful rendered results contain bounded JSON receipts with call/Session/task/run identities, versions, parameters, hashes, QC and up to 1,000 per-feature rows. When requested details exceed that limit, `truncated` is true. Totals, output and validation still cover every feature. `includePerFeature: false` reduces measurement response size while preserving output fields. Failure uses native error results rather than success-shaped empty values. No system prompt, model provider, token-accounting or KV-cache behavior is modified. Tool schema/result tokens depend on enabled tools and returned rows.

## Dev Note

<details>
<summary>Verification and release evidence</summary>

Set `PYTHON` to the approved interpreter for both geometry and packaging tests and `READ_ONLY_HOST` to the built Host checkout. Set `TEST_OUTPUT` to the absolute path of an isolated test output directory outside the source tree.

```sh
"$PYTHON" -m pytest packages/gis/vector-geometry/tests -q
"$PYTHON" packages/gis/vector-geometry/test-isolated.py --host "$READ_ONLY_HOST" --output "$TEST_OUTPUT"
```

The isolated script performs package-only strict TypeScript/declaration compilation, ESM bundling, npm packing and extraction, then actual native Cordis `ctx.tools.register`/`ctx.tools.execute` calls from the packed artifact. Tests include analytic rectangles/holes/3–4–5 lines, simplification oracles and deviation negative controls, meaningful invalid bowtie repair (two area-4 triangles), all repair families, source bytes/FIDs/null/binary/Unicode attributes, CRS/unit/dimension/type failures, path protection, overwrite races, busy/cancellation/deadline/disposal and inode-safe cleanup. The public [Natural Earth Luxembourg subset](tests/data/sources.json) exercises all three operations again; independent translated shoelace and segment-length sums validate area/perimeter. It is generalized cartography, not a surveyed truth dataset.

</details>

`vector.buffer` buffers 2D points, lines and polygons in a projected metre CRS. Supply a positive `distance_m` and optionally 1 to 64 `segments` per quadrant (alias `quad_segs`, default 16). The GeoPackage preserves source attributes and feature IDs unless `dissolve` is true, which emits one union feature. The receipt includes the output layer name, the CRS definition and its authority code when present, along with input and output hashes, area and expanded extent from independent OGR readback.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.

## Workflow execution

The geometry worker requests one CPU thread. The workflow declarations preserve input coordinate reference systems and units and require a projected metre CRS for metric operations.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `vector.buffer`, `vector.geometry.measure`, `vector.geometry.repair`, `vector.geometry.simplify`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Native verification covers Fedora x86_64. Windows OCI verification is pending. Native dependency redistribution and complete transitive legal/ABI review remain unverified; preserve system RPM notices/source obligations when provisioning the approved runtime. The package requires the external system runtime. A process timeout plus budgets does not constitute an adversarial OS sandbox. Trusted workspace ownership is still required against arbitrary same-user malicious mutation after the final checks. The package does not freeze source database triggers or execute arbitrary SQL. No Shapely dependency exists. Full profile composition, PluginManager installation, HMR, and suitability for survey, scientific, or business use remain unverified.
