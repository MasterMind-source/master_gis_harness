---
description: "Validate bounded GeoPackage structure and apply explicit, auditable attribute mappings into a new output for GIS Harness Host deployments."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-schema-clean

English | [中文](README.zh.md)

## Summary

Use `dataset.schema_validate` to check GeoJSON or GeoPackage vector fields, declared CRS, units, two-dimensional geometry, and explicit field and value rules without editing the source. Use `dataset.attributes.clean` to apply an explicit mapping and ordered operations to attributes. It publishes a new GeoPackage after reopening it and checking every record. Profile installation and certification of topology, location, or business meaning are outside this package's scope.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Both tools require spatial GeoJSON or GeoPackage with a source CRS. `schema.crs` only validates that CRS. Supply a UTF-8 CSV as `table` during validation to inspect headers, row count and blank counts. Each receipt includes the CSV path and digest when supplied.

For a single-layer GeoJSON, omit `layer` or provide the filename stem to resolve its internal layer name. The receipt reports the resolved name. Use the exact layer name for GeoPackage. `keepFields` projects exact spatial field names in the given order before applying `maxFields` (64 in the integrated pack, up to 128). Include every spatial field you reference, including the join key. The source scan accepts at most 512 fields. With `onInvalid: "quarantine"`, the full source schema must fit `maxFields`.

For a CSV join, set `onInvalid: "fail"` and supply `join` with CSV `input`, spatial `leftKey`, CSV `rightKey` and `normalize` (`exact` or `trim_upper`). Both keys are strings. Use `columnAliases` to map up to 128 exact CSV headers of 1–512 UTF-8 bytes to simple names before the 63-character header limit is checked. Resulting names must be unique ignoring case. Use those names in CSV validation reports, `rightKey`, `repair.field` and `csv.Column` in `fieldMap`. An optional owner-confirmed `repair` sets one blank CSV key to `key` when another `field` matches `equals` exactly once.

The default `joinMode: "strict"` requires a complete one-to-one match after normalization. Set `joinMode: "left"` to preserve every spatial feature. Blank or unmatched spatial keys, including repeated sentinels such as `-99` with no CSV match, produce SQL NULL in CSV-derived targets. Define those targets as nullable. Repeated spatial keys can use the same matching CSV row. Left joins count blank-key and unused CSV rows as extras and reject duplicate nonblank CSV keys after normalization. Use `map_null` with explicit `nullTokens` such as `["", "NA"]` to convert matched CSV values to NULL before type conversion.

The join receipt records `totalFeatures`, `matchedFeatures`, `validObservations`, `unmatchedFeatures`, `matchedNullFeatures`, `noDataFeatures` and `extraTableRows` under `matchRate`. A matched feature counts as valid when all mapped CSV values other than the join key are non-null after conversion. `noDataFeatures` combines unmatched features and matched features with null observations. `qc.matchRateMatches` confirms agreement with independent readback.

Mount `gis-schema-clean` as a function Plugin in a Host composition that already provides `tools` and the Host's `LocalSubprocessRuntime`. Configure the absolute Python executable, GIS authorization root and positive file, output, feature, field and runtime budgets. The selected interpreter must import GDAL/OGR 3.11.5; no dependency discovery, download, installation, or alternate backend is performed. The caller must supply a real Session and use its workspace root.

`dataset.schema_validate` reads one Session-relative `.geojson` or `.gpkg` layer. It reports fields, declared CRS, coordinate units, geometry type, nullability, geometry findings and ordered value-rule counts. Validation and cleaning accept homogeneous 2D polygonal layers that mix Polygon and MultiPolygon. The reported geometry type is MultiPolygon, and cleaning writes Polygon features as one-part MultiPolygons. Optional field types are limited to string, integer, real, boolean and date. Value rules are `not_null`, finite numeric `range`, and typed `allowed_values`; pattern rules, SQL and rule expressions are refused. A missing source CRS is reported as an error rather than inferred. Validation returns `passed` or `failed`; a failed check does not modify the source.

`dataset.attributes.clean` requires a nonempty explicit source-to-target field map, each target type and nullability, an ordered list of `trim`, `change_case`, `replace_value` or `map_null` operations, and an explicit `onInvalid` policy. Type conversion rejects values that cannot be represented without loss. `fail` creates no published output if a feature is invalid. `quarantine` copies each invalid feature's complete original attributes and geometry into a `quarantine` layer and returns its count and bounded issue report. The primary output preserves coordinates and layer CRS. QC checks geometry after polygon promotion. Field and rule counters cover attempted operations across all source rows, including rows later quarantined; independent QC replay does not increment them. Each counter records attempted, passed, failed, changed and nullified operations, with unattempted counts for work skipped after a row failure. Rule `applied` aliases attempted; field `converted` aliases changed, while report `converted` counts accepted rows and report `nullified` counts successful rule transitions to null.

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

The deployment supplies the Python interpreter, GDAL/OGR 3.11.5 and its native libraries, including PROJ. Verify native compatibility and dependency licenses for the target system. The tools use OGR for both operations.

Set `SCHEMA_CLEAN_BACKEND_PYTHON` or `GIS_BACKEND_PYTHON` and `SCHEMA_CLEAN_WORKSPACE_ROOT` before loading the sample `cordis.patch.yml`.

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

## Interaction details

The model can request the two registered tools with explicit field and validation parameters. Outputs contain bounded findings or a cleaning receipt; unsupported rules, unsafe paths and invalid mappings fail closed. These tools make no claim about topology, positional accuracy, or the truth of domain rules.

## Dev Note

None.

## Workflow execution

The schema worker requests one CPU thread. Its workflow declarations require workspace authorization and distinguish read-only validation from attribute cleaning that publishes a new vector file.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `dataset.attributes.clean`, `dataset.schema_validate`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Use a deployment-controlled local filesystem and prevent hostile concurrent writes. Linux path pinning is the validated runtime. OGR behavior can vary by build. Output byte limits are checked before publication, so provision disk space for temporary writes.
- Cleanup preserves temporary entries whose device and inode ownership cannot be confirmed. If the source changes before publication, delivery stops. A detected source change after publication returns `PUBLICATION_UNKNOWN` and preserves the output. Inspect the reported Session-relative path and expected SHA-256 before deciding whether to retry or delete the output.
