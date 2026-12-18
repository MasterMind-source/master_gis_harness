---
description: "Validate bounded GeoPackage structure and apply explicit, auditable attribute mappings into a new output for GIS Harness Host deployments."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-schema-clean

English | [中文](README.zh.md)

## Summary

Inspect GeoPackage vector fields, declared CRS, units and two-dimensional geometry, then check explicit field and value rules without editing the source. Clean attributes only through an explicit mapping and ordered operation list, publishing a new GeoPackage after a full reopen and readback check. Existing `dataset.inspect` stays owned by the QGIS implementation. This package does not install a profile or certify topology, location or business meaning.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Mount `gis-schema-clean` as a function Plugin in a Host composition that already provides `tools` and the Host's `LocalSubprocessRuntime`. Configure the absolute Python executable, GIS authorization root and positive file, output, feature, field and runtime budgets. The selected interpreter must import GDAL/OGR 3.11.5; no dependency discovery, download, installation, or alternate backend is performed. The caller must supply a real Session and use its workspace root.

`dataset.schema_validate` reads one Session-relative `.gpkg` and exact layer. It reports fields, declared CRS, coordinate units, geometry type, nullability, geometry findings and ordered value-rule counts. Optional field types are limited to string, integer, real, boolean and date. Value rules are `not_null`, finite numeric `range`, and typed `allowed_values`; pattern rules, SQL and rule expressions are refused. A missing source CRS is reported as an error rather than inferred. Validation returns `passed` or `failed`; a failed check does not modify the source.

`dataset.attributes.clean` requires a nonempty explicit source-to-target field map, each target type and nullability, an ordered list of `trim`, `change_case`, `replace_value` or `map_null` operations, and an explicit `onInvalid` policy. Type conversion rejects values that cannot be represented without loss. `fail` creates no published output if a feature is invalid. `quarantine` copies each invalid feature's complete original attributes and geometry into a `quarantine` layer and returns its count and bounded issue report. The primary output copies source geometry and layer CRS without transforming either. Field and rule counters cover attempted operations across all source rows, including rows later quarantined; independent QC replay does not increment them. Each counter records attempted, passed, failed, changed and nullified operations, with unattempted counts for work skipped after a row failure. Rule `applied` aliases attempted; field `converted` aliases changed, while report `converted` counts accepted rows and report `nullified` counts successful rule transitions to null.

Both tools reject absolute paths, URI syntax, traversal, symbolic links, ambiguous layer names, existing output files, busy GeoPackages, unsupported drivers, missing CRS, unsupported geometry, excess arguments, fields, features, file bytes or runtime. `maxFileBytes` bounds source snapshots; `maxOutputBytes` independently bounds cleaned output, delivery and publication checks, and may exceed the input limit. Close other writers before calling a tool. Do not retry an uncertain publication: inspect the reported output path and hashes first.

A minimal Host deployment uses an explicit patch entry, not a package installation command:

```yaml
- id: gis-schema-clean
  name: gis-schema-clean
  config:
    python: /absolute/path/to/python3
    workspaceRoot: /authorized/session/root
    maxFileBytes: 16777216
    maxOutputBytes: 16777216
    maxFeatures: 100000
    maxFields: 128
    timeoutMs: 30000
```

The selected interpreter, GDAL 3.11.5 build, its native libraries and their licenses remain deployment-owned. Historical verification used `/path/to/gis-python/bin/python3`, GDAL 3.11.5 and PROJ 9.6.2; this is evidence for that local Linux host only. It is not Fedora compatibility or a complete dependency/license approval. No QGIS, second dataset inspector, or conversion backend is required.

Set `SCHEMA_CLEAN_BACKEND_PYTHON` or `GIS_BACKEND_PYTHON` and `SCHEMA_CLEAN_WORKSPACE_ROOT` before loading the sample `cordis.patch.yml`. The isolated test falls back to its invoking interpreter and uses `SCHEMA_CLEAN_PROJ_DATABASE` to select the PROJ database recorded in evidence (default `/usr/share/proj/proj.db`).

-----

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Host execution and audit record</summary>

The package registers only `dataset.schema_validate` and `dataset.attributes.clean`. A private Session snapshot is passed to the isolated Python OGR helper. Output is built in an exclusive private directory, closed, reopened and checked record by record before same-filesystem exclusive publication. The Host compares input hashes, verifies output identity and hash, and retains uncertain publication for operator review. Both receipts retain complete explicit parameters (including the validation schema), plugin/tool/schema versions, `callId`, Session identity, source paths and hashes, runtime identity, execution timestamps and task/run identifiers. Cleaning also records output paths and hashes, mapping, rule order, counters and readback results. Cancellation and disposal terminate and join the managed child before cleanup. See [engine.ts](src/engine.ts), [backend.py](src/backend.py), and [schema.ts](src/schema.ts).

</details>

-----

<a id="further-exploration"></a>

## Further Exploration

See the [GDAL/OGR vector API](https://gdal.org/en/stable/api/vector_layers.html), the [GIS package group](../README.md), and [repository defensive patterns](../../../docs/defensive-patterns/general.md).

-----

<a id="model-experience"></a>

## Interaction details

The model can request the two registered tools with explicit field and validation parameters. Outputs contain bounded findings or a cleaning receipt; unsupported rules, unsafe paths and invalid mappings fail closed. These tools make no claim about topology, positional accuracy, or the truth of domain rules.

## Dev Note

<details>
<summary>Maintainer verification evidence</summary>

The isolated build produces and tests the packed package using read-only built Host peers and temporary task-local files. It does not install this plugin into a shipped profile. The test suite creates small local GeoPackages through OGR. Research evidence (A) is the supplied GDAL/OGR selection and bounded algorithm design; candidate build evidence (B) is strict package-only TypeScript compilation, bundling and tarball inspection; Host execution evidence (C) exercises the packed artifact with actual built Cordis peers, ToolsService, native executor and local managed subprocess. The test uses a minimal Host-issued Session context, not a durable Session log or full profile launch. The isolated report records exact commands, peer revisions and versions, runtime identity, source hashes, packed artifact hash, native test output and temporary-instance removal. Package-only compilation does not establish repository-wide build or hygiene acceptance.

</details>

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `dataset.attributes.clean`, `dataset.schema_validate`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- <a id="known-limitations-and-deferred-work"></a>

Only Linux path pinning and the stated local GDAL 3.11.5 runtime have been exercised. Use a deployment-controlled local filesystem: inode checks detect the tested replacements, but are not an operating-system sandbox against a hostile concurrent writer. Output byte limits are checked before publication, not enforced as a filesystem quota while OGR writes. Cleanup verifies exact device/inode ownership and preserves unknown or replaced temporary entries for operator recovery. PATH failures omit absolute filesystem paths; uncertain publication reports the Session-relative output and expected SHA-256 and retains the output. A detected source change before publication refuses delivery; a change after exclusive publication returns PUBLICATION_UNKNOWN and preserves the published file. No automatic retry or deletion of uncertain output is permitted. Other operating systems, Fedora packages, native ABI compatibility, transitive licenses and full profile installation require independent deployment verification. OGR driver semantics can vary by build. The accepted helper uses no QGIS and does not certify scientific or business correctness.

<a id="dev-note"></a>
