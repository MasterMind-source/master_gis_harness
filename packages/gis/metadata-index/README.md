---
description: "Session-authorized bounded GIS metadata projections."
kind: package-bundle
---

# gis-metadata-index

English | [中文](README.zh.md)

## Summary

Session-authorized bounded GIS metadata projections.

## Table of Contents

- [Usage](#usage)
- [Host setup](#host-setup)
- [Query and semantics](#query-and-semantics)
- [Verification](#verification)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Native Cordis metadata index for canonical II-A `gis-metadata-index`. This volatile MVP consumes existing bounded producers and exposes only `gis_metadata_index.query`. It neither registers `dataset.inspect` nor introduces `dataset.layer_summary`.

## Host setup

Mount native Tools and executor services first, then mount this Plugin with explicit `Config`. `workspaceRoot` must be absolute. Supply a live `authorize(scope, relativePathOrNull)` callback: null checks the Session; each path checks current source permission. Session ids, workspace URIs, file names and source versions are never authorization credentials. The callback is trusted deployment code, must settle promptly, honor cancellation and derive access from native host state.

Bind `preview` to the existing `gisDataPreview` service. Bind `validator` as `{ service: ctx.gisSchemaClean, deployment }`, where `deployment` is the same frozen configuration object the trusted host used to mount that exact schema-clean service. Freeze it before mounting either service; do not reconstruct limits from model input, a result receipt, a separate profile or guessed defaults. The host owns checking this association, as it owns `authorize`. A frozen object prevents configuration drift; it does not authenticate an arbitrary service or a caller's claim. The existing producer exposes no per-request feature budget or verifiable configuration accessor. A host that cannot establish this binding must omit the adapter, which returns `NOT_IMPLEMENTED`.

Validation acquisition checks deployment bounds before calling `schemaValidate`: positive safe integer `maxFeatures` ≤2000, `maxFields` ≤128 and `maxFileBytes` ≤16 MiB, with the same workspace root. Missing, mutable or incompatible deployment facts refuse as `NOT_IMPLEMENTED`; there is no full-scan fallback. The shipped schema-clean configuration allowing 100000 features is incompatible and cannot be used for index acquisition. The producer's own configured preflight rejects oversized layers before feature iteration; output-size checks alone do not constrain producer work. The index independently hashes and limits source bytes before and after preview and validation calls.

Host calls `ctx.gisMetadataIndex.refreshPreview(path, execution)` or `refreshValidation(path, layer, execution)` with native Session identity, workspace root and signal. Acquisition invokes the producer itself; there is no API accepting caller metadata, receipts, trusted flags or arbitrary GIS SQL. These host methods are deployment APIs, never model Tools. Direct programmatic mounting is required for the host callbacks; this package has no runtime Loader `Config` schema. The bundle patch inserts one disabled row; enabling that row does not supply authorization or trusted producer adapters.

Required positive integer budgets: `maxRecords` (at most 10000), `maxIndexBytes`, `maxRecordBytes`, `maxSessions` (at most 1000), `maxSessionOperations`, `maxSessionHashBytes`, `maxSourceBytes` (at most 16 MiB), `maxQueryHashBytes`, and `timeoutMs`. A reasonable small deployment uses 32 records, 1 MiB index, 64 KiB records, 16 Sessions, 200 operations per Session, 1 GiB cumulative Session hashing, 1 MiB sources, 32 MiB per-query hashing, and 30000 ms deadlines. Larger preview and validation sources are refused; producer limits are never expanded. Session and per-query byte budgets charge actual bytes read, including reads from failed or postvalidation paths; each read is capped by source size, per-source cap and both remaining budgets. The index is volatile and Session budgets reset on disposal.

Bind `Config.scientific.readDirectory` to a host-owned `WorkspaceDirectoryReader.read`. Configure a local Docker-compatible client and optional Unix socket, offline scientific image, codec directory, raster runtime and read count, byte, coordinate, member, depth, decompression and memory budgets. Set `selinuxLevel` when the host provisions an SELinux level for these read-only mounts.

On Linux, GIS presets use `Config.bundledScientific` to bind the installed decoder and a workspace directory reader. Set `GIS_SCI_SELINUX_LEVEL` when the mounted files require a specific label. Obtain the handle with `agentPresets.serviceFor(agent, 'gisMetadataIndex')`. Each operation checks the live Agent, session and workspace. A different initiating Agent or a disposed mount invalidates access.

`refreshScientific(path, execution)` inspects NetCDF, HDF5 and Zarr headers for variables, dimensions, CRS and coordinate extents. Temporal ranges retain CF values, units and calendar. Spatial ranges with a known CRS use its units. Coordinate reads beyond budget yield `unknown`. The sandbox runner mounts the authorized source read-only for bounded header reads, even for large sparse files. The bundled profile checks regular files with `workspaceFiles.stat` and verifies that each Zarr directory resolves inside the live Session workspace. Hidden paths are refused except for the Zarr metadata files `.zgroup`, `.zarray`, `.zattrs` and `.zmetadata`. Zarr requires a complete authorized member inventory under entry, depth, stored-byte and decompression limits. For GeoParquet (`.geoparquet` or `.parquet`), bounded footer inspection reports the primary geometry column, declared CRS and bounds, feature count and attribute schema.

`discoverScientific` and the `discovery` from `refreshScientific` return a workspace-relative path, byte count and stat version. Zarr member paths are store-relative, sorted by ordinal string order. Query rechecks stat evidence and returns null `sourceHash` for scientific records. Approval code computes and verifies full-file digests or one canonical Zarr member-list root digest outside SQLite write transactions.

## Query and semantics

The Tool derives scope from the native Session. Optional `text`, `format`, `crs`, `fieldName`, and `geometryType` filters accept at most 128 characters. `limit` is 1–100, default 50; cursor is at most 512 bytes. Fields and geometry filters only match reported facts. Results are sorted by relative path and scoped record id. Returned records include `recordId`, `indexedAt`, source identity fields, format, layers, explicit coverage, and producer identity.

Preview acquisition retains reported feature counts, extent, CRS, raster dimensions and band count. A declared GeoTIFF vertical datum is reported as `raster.verticalDatum`. Thumbnail finite range is explicitly **sampled**, never a dataset-global statistic. Missing fields, geometry type, raster data type, geotransform and unknown no-data meaning stay explicit; no guessing. Schema validation supplies bounded exact counts, fields, CRS and geometry type for one named layer, with unknown extent. A path holds at most one preview and eight per-layer validations, deduplicated by method/layer, only for the exact same source SHA-256 and Session scope. The combined view retains reported preview extent and all validated layer fields; at most eight combined layers are allowed. Byte changes discard every older observation. Failed refresh, conflicting exact counts, format/source mismatch or exceeded combined byte/count budgets hide the old record rather than publish partial facts.

Each `projections` entry carries its own source hash, path, layers, facts and producer. Combined facts have no single `producer` field: preview owns its reported extent/raster facts; each validation owns its named layer's fields and findings. A preview refresh cannot overwrite a retained same-hash failed validation. `validation.validationStatus` preserves the actual producer `passed`/`failed` result, with bounded counts of field/geometry findings and failed rules, plus whitelisted finding kinds. Counts describe the producer's reported findings (geometry reporting is capped upstream), not a complete defect census. Raw diagnostics, feature identifiers, attributes and private paths are omitted. `scienceStatus` is always `UNVERIFIED`, including a passed structural validation.

Preview producer version/backend version are unknown; validator versions come from its result. Acquisition is explicitly `direct-host-service`: validator call id is host correlation, not a persisted Tool receipt. Preview preserves the producer's hash-matched upstream source call id and QC when available, otherwise null. Neither id confers permission or claims that acquisition itself was a persisted Tool invocation. Record/index byte budgets include both the combined facts and retained projection facts, so source history cannot bypass memory/output budgets.

Queries reauthorize sources without decoding their formats. Preview and validation records use a bounded byte identity check; missing, changed, revoked, symlinked and active-journal sources are removed before results. The current identity backend requires Linux `/proc/self/fd` verification before reading an opened file; other platforms return `NOT_IMPLEMENTED`. SHA-256 denotes bytes, not a path's access rights. Stable pages bind signed opaque cursors to scope, filters, limit and index revision; mutation invalidates prior cursors as `STALE_CURSOR`. Tampering and scope/filter mismatch return `INVALID_CURSOR`. Revision is global to this Plugin instance; another Session's mutation may invalidate a cursor but cannot disclose its records. Queries exceeding hashing budgets fail rather than return partly validated pages. Access and bytes may change after the final check; no transaction across external files or authorization providers is claimed.

Overlapping operations and scientific inspections that cannot reserve resources return `BUSY`. Cancellation and disposal propagate signals, await the trusted producer and prevent publication. Adapters must cooperate with cancellation; hostile callbacks cannot be forcibly terminated. Errors are redacted stable `GIS_METADATA_INDEX:*` codes. Source files are never mutated by the index. Producer parsing and sandbox ownership remain with existing services. Record/index byte budgets include retained identity and timestamp wrappers, with a small conservative serialization reserve.

## Verification

Run `python -B -m pytest -p no:cacheprovider -q packages/gis/metadata-index/tests` with GDAL/OGR and Pillow installed. From the package directory, run `python test-isolated.py --host <built-host> --output <output-directory> --python <python-path>` to check the packaged plugin.

Public samples include GDAL’s `byte.tif` and Natural Earth and QGIS GeoJSON. The sample directories record sources, licenses and SHA-256 digests.

## Interaction details

One discoverable query Tool adds a fixed parameter/description cost. Results contain at most 100 metadata records per call; bounded record/index budgets also bound serialized output, but independently attributed projections repeat some facts and increase tokens. Use narrow filters and smaller pages to reduce model tokens. Cursors are bound to the requested filters and limit; unchanged query prefixes are stable within one snapshot. `indexedAt` remains stable until refresh, while snapshot ids and cursors change on mutation, affecting reusable KV-cache prefixes. Host acquisition is never exposed as a model ability to claim trusted source history.

## Dev Note

None.

## Workflow execution

The workflow declaration in package.json scopes the read-only lookup to authorized Session metadata. It uses the recorded bounded projections as its evidence.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_metadata_index.query`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- GPKG preview caps remain 2000 features, 40000 vertices and 8 layers. Feature pagination, large-layer inspection and global raster statistics are `NOT_IMPLEMENTED`. Index recovery is in-memory only. Linux is the verified platform. Full Loader/profile composition, PluginManager/Registry installation and formal host integration belong to the parent integration gate and are not certified by the package-local tests. This package adds no root aggregate registration or shared configuration. A deployment must supply real Session authorization and cooperating producer services; enabling the disabled patch alone is insufficient.
