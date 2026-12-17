---
description: "Bounded two-dimensional GeoPackage reprojection and internal point conversion with explicit local GDAL/PROJ dependencies."
kind: "package-bundle"
---

# @deepseek-ai/dsh-gis-coordinate

English | [中文](README.zh.md)

## Summary

Convert valid two-dimensional GeoPackage layers between EPSG:4326 and EPSG:32654 or from EPSG:4326 to EPSG:26918 while preserving attributes and geometry structure. Each successful file operation returns a new path, source/output hashes, native Session/call identity and full readback QC. A Host-only service converts small point arrays between EPSG:4326 and EPSG:32654. Local GDAL/OGR, OSR and PROJ are required; successful conversion does not certify survey accuracy.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Validation and samples](#validation-and-samples)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

Use the existing Host ToolsService, native tool executor and local subprocess provider. The bundle patch declares the single `gis-coordinate` row; the deployment must supply its configuration before activation. This candidate is validated by a task-local build and packed-artifact native execution, using read-only Host peer projections. This is **not a package-manager installation** or proof that registry/profile installation works. The package contains no application launcher.

### Host configuration

The normal deployment composes the package into a `dsh` profile overlay, using the Host's existing tools, native executor and local subprocess services. Resolve the package and its declared workspace dependencies through the Host build/package environment. Configure the row below with deployment-owned canonical absolute paths; do not copy task paths into shared configuration. Profile activation through `dsh plugin` is not exercised by this candidate.

```yaml
- id: gis-coordinate
  name: '@deepseek-ai/dsh-gis-coordinate'
  config:
    python: /absolute/path/to/python-with-osgeo
    projDatabase: /absolute/path/to/proj.db
    workspaceRoot: /absolute/permitted/workspaces
    timeoutMs: 30000
```

| Field | Requirement | Meaning |
|---|---|---|
| `python` | Required | Absolute executable importing `osgeo` under `-I`; no backend discovery. |
| `projDatabase` | Required | Explicit installed `proj.db`, used by both operation selection and OSR. |
| `workspaceRoot` | Required | Canonical, non-symlink directory containing the allowed native Session workspaces. |
| `timeoutMs` | Default 30000 | Integer 1–120000, covering validation, processes, QC and publication. |

The native executor supplies `agent.session.header.cwd`, Session id, call id and cancellation signal. Both the configured root and the actual Session root constrain every file operation. A missing Session or an unauthorized root fails explicitly. The internal `gisCoordinate.coordinateTransformPoints(request, exec)` requires a trusted Host-issued execution context with those same identities and authorization; never take that context from model JSON.

### External dependency exception B

The controlled single backend uses system GDAL/OGR/OSR and PROJ. Shipping a second QGIS stack adds substantial dependencies without independent numerical certification: QGIS and OSR commonly share PROJ. This bounded adapter selects a real PROJ operation, pins its pipeline into OSR, writes the GeoPackage with OGR, and independently reopens all output rows for structural/attribute/vertex QC. This replaces the design's QGIS execution step for the supported CRS pairs. It does not claim an independent implementation of projection mathematics.

System native dependencies are an explicit exception to a self-contained B distribution. The exercised environment has Node 24.18.0, Python 3.14.5 at `/usr/bin/python3`, GDAL 3.11.5, PROJ 9.6.2 and `/usr/share/proj/proj.db`. Cordis is 4.1.0 and native Harness peers are 0.2.2-rc.1; TypeScript 6.0.3 and esbuild 0.28.2 build only this package. The isolated test receipt records actual versions and database/source hashes. These observations are not a full Fedora ABI, dependency vulnerability, or transitive-license audit.

The deployment owner must install ABI-compatible Python bindings, GDAL libraries, PROJ shared library and matching database through a trusted OS distribution or managed environment. A generic pip-only GDAL install is not an established installation path here. `test-isolated.py` verifies the installed bindings, builds and packs the candidate, then executes the packed code with the actual native providers; missing dependencies produce a nonzero result. No dependency download, package-manager installation, shared build, or silent fallback occurs. GDAL and PROJ have MIT-style main licenses; deployed drivers, SQLite and other native dependencies retain their own terms and require deployment review. The included `PROJ-COPYING` applies to the sample subset, not a license closure for the system libraries.

### Inputs, results and refusals

`vector.reproject` retains exactly four required string parameters: `input`, `layer`, `output`, `targetCrs`. The JSON schema does not introduce a target enum. Execution accepts reciprocal EPSG:4326/32654 and forward EPSG:4326 to EPSG:26918 within UTM zone 18N. It reads the actual source layer CRS and uses the geographic extent to select the NAD83 operation. The rendered receipt retains the selected operation and PROJ database digest. The canonical execution value also carries the PROJ database metadata rows. Paths must be Session-relative `.gpkg` files without traversal, URLs, symlinks or transaction sidecars; the output parent must exist and the destination must be new. Layer names start with a letter and contain at most 63 letters, digits or underscores.

Inputs and outputs are limited to 128 MiB. A layer must contain 1–100000 valid nonempty 2D unmeasured Point, LineString, Polygon, MultiPoint, MultiLineString or MultiPolygon features, with at most 4000000 bytes per geometry and 64 MiB of total geometry WKB. Unsupported/list-valued attributes fail rather than silently losing data. Longitude/latitude is traditional x/y in degrees, bounded to [-180,180]/[-90,90]; UTM eastings are [100000,900000] and northings [0,9400000] metres. These are safety bounds, not evidence that the data belongs in the intended zone.

Internal point requests have exactly `sourceCrs`, `targetCrs`, `axisOrder: traditional_xy` and 1–1000 finite numeric coordinate pairs. Z/M, extra fields, unknown/same CRS and partial results are rejected. Operations require a real database identity and operation; networking, ballpark transformations and external grids are forbidden.

Successful file receipts retain the compatible `success`, `tool`, `callId`, `sessionId`, `input`, `output`, `parameters`, `engine`, `qc` and `cleanupWarnings` fields. They include actual GDAL/PROJ/Python versions, operation pipeline, backend hash, database SHA-256, plugin version and execution timestamps; task/run ids come from Host environment and are explicitly null outside task orchestration. Point receipts include the same operation facts and Host execution identity. Tool failures throw through the native executor; point failures return `{ok:false,error:{code,message,retryable}}` without coordinates. Only BUSY is marked retryable. Check native Session results and file hashes before retrying an unknown publication state.

The plugin does not create a separate coordinate database or send coordinates over a network. Tool results enter the existing native Session flow; the internal service does not log point arrays itself. Do not place sensitive coordinates or deployment paths in public evidence.

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

[The engine](src/engine.ts) snapshots a bounded input into a private directory, executes [the backend](src/backend.py) through the existing local managed subprocess service, copies the output, and runs complete QC on that copy. QC matches every row once, preserving field definitions, attributes, geometry structure and each vertex within 0.001 metre or 1e-8 degree. Source hashes are checked again before exclusive hard-link publication. File descriptors and Linux `/proc/self/fd` constrain path identity; a failed post-publication check retains the published output and reports `PUBLICATION_UNKNOWN` instead of attempting a path-based rollback. Cleanup pins the original temporary directory descriptor, validates its device/inode and location, and removes only registered regular files without recursive traversal. Moved/replaced directories, symlinks, unknown entries and changed file identities fail with `CLEANUP_OWNERSHIP`; resources are preserved for operator inspection. Source, delivery and identity-channel files are registered from their exclusive-create handles, never reacquired as newly owned from a later pathname observation. Immediately after OGR CreateDataSource succeeds, the backend stats its new output and writes its device/inode to a per-operation identity channel through `/proc/<Host-pid>/fd/<fd>`. The Host holds that channel descriptor until cleanup, reads it after backend exit even on failure/cancellation, and registers the result only when the current regular file matches that creation identity. It never reads a replaceable channel pathname or precreates an empty GeoPackage. Missing/invalid identity leaves backend files unowned; cleanup preserves unknown files and reports `CLEANUP_OWNERSHIP`. Direct Python backend callers may omit the channel. Cancellation does not suppress cleanup failures. Stop concurrent writers, inspect the reported directory and output hashes/ownership, and recover retained files manually before retrying. These checks do not provide atomic conditional unlink against arbitrary same-user concurrent file replacement; deployments must exclude hostile writers from the Session workspace during execution. No claim of universal race safety is made.

One active operation per plugin instance is allowed; overlap returns BUSY. Abort, timeout and plugin disposal terminate the managed process range and await exit before cleanup completes. Registration is a Cordis effect; disposal removes the Tool and stops the service. [The entry](src/index.ts) rejects a different subprocess provider and adds no other public Tool or generic GIS provider.

Point QC is **finite/range validation only**. Its compatibility fields `maxError=0` and `tolerance=0` are placeholders, not a measured independent error or zero uncertainty; `numericErrorEvaluated=false` makes this distinction explicit. Vector QC also shares the same PROJ algorithms with execution. Test controls provide additional limited numerical evidence, not per-call independent certification. `accuracyMetres` is backend operation metadata, never a guarantee of input measurement accuracy. All results retain `scientificStatus=UNVERIFIED`.

</details>

## Validation and samples

Use the task-provided absolute Python launcher for both checks; the installed GIS backend remains the explicitly configured system Python. From the Host worktree the acceptance operations are:

```text
<acceptance-python> -B -m pytest -p no:cacheprovider -q packages/gis/coordinate/tests
<acceptance-python> packages/gis/coordinate/test-isolated.py --host <host-worktree> --output <task-output>/native-finish
```

The script copies only this package, projects existing built Host peers read-only through task-local symlinks, compiles TypeScript, bundles ESM, packs an npm archive and runs native tests against the extracted archive. It removes its temporary instance and writes `coordinate-results.json` with command exits, runtime/peer versions, artifact/source hashes and cleanup evidence. This proves a locally packed executable artifact, not an installed dependency closure or a complete profile boot. Host aggregate build/check, repository documentation gates and registry installation remain integration checks outside this package-only validation.

[Python tests](tests/test_coordinate.py) exercise A operation selection and independent test-only Snyder USGS PP1395 arithmetic controls (0.002 m tolerance near zone 54's central meridian), and B full geometry/attribute QC with deliberate mutations. [Native tests](tests/native.test.mjs) exercise C real Cordis/ToolsService/native executor/subprocess execution, all six geometry families in both directions, Session authorization, disposal, live cancellation/deadline, source mutation and concurrent output conflict. A test-only launcher holds a real backend result at a readiness barrier to make races observable; it does not replace GIS computation or native services.

[Sample identities and sources](tests/data/sources.json) record URLs, retrieval information, subset descriptions and SHA-256 values. D1 is the PROJ 9.6.2 UTM regression sample adapted by a central-meridian longitude shift from zone 32 to zone 54, under the included MIT-style [notice](tests/data/PROJ-COPYING); it is not independent truth. D2 is Natural Earth's public-domain generalized Tokyo populated-place point with original properties; it is real geographic data, not survey control. D0 is generated CC0 synthetic geometry and attribute data, including holes, multipart and invalid cases. The independent Snyder arithmetic lives only in tests, never in the production algorithm. These small samples do not represent arbitrary engineering workloads.

## Model Experience

### Bounded reprojection

#### What the model sees

One Tool, `vector.reproject`, with the four-string schema and a new-file receipt or native failure. No point Tool, prompt section, raster transform, or arbitrary EPSG operation is added. Confirm the UTM zone and axis order before transformation. Check the deployed maxFeatures, maxFileBytes and maxWkbBytes against the layer. For large jobs set timeoutMs up to 120000. Read back by FID and measure projected residuals independently. Point receipts contain range checks only.

#### Token effect

The schema and each Tool result consume tokens in the ordinary native request/transcript. The plugin introduces no background model request and does not attach datasets or geometries to prompts.

#### KV Cache effect

The fixed schema can share a request prefix; call parameters, hashes, paths and timestamps change result content. No custom KV-cache mechanism is introduced.

## Known Limitations and Deferred Work

- Scientific certification and Windows execution are UNVERIFIED. Linux `/proc/self/fd` and hard-link publication are required by this candidate; no portable implementation is claimed.
- Only the stated EPSG transformations, 2D coordinates and GPKG are supported. No grid downloads, epochs, vertical transforms, rasters, generalized GIS backend or scientific error propagation are supplied.
- Same-engine QC cannot detect a common PROJ mathematical defect. Independent arithmetic tests cover a small domain, and generalized D2 data does not establish field accuracy.
- Full dependency/license closure, package-manager/profile installation, shipped-profile recorded Session snapshots, Fedora distribution matrix and repository-wide build/documentation gates require integration review. The included native test supplies a minimal Host-issued Session context, not a complete interactive Agent lifecycle.

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
