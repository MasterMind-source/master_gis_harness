---
kind: reference
---

# gis-metadata-index

Native Cordis metadata index for canonical II-A `gis-metadata-index`. This volatile MVP consumes existing bounded producers and exposes only `gis_metadata_index.query`. It neither registers `dataset.inspect` nor introduces `dataset.layer_summary`.

## Contents

- [Host setup](#host-setup)
- [Query and semantics](#query-and-semantics)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Verification](#verification)

## Host setup

Mount native Tools and executor services first, then mount this Plugin with explicit `Config`. `workspaceRoot` must be absolute. Supply a live `authorize(scope, relativePathOrNull)` callback: null checks the Session; each path checks current source permission. Session ids, workspace URIs, file names and source versions are never authorization credentials. The callback is trusted deployment code, must settle promptly, honor cancellation and derive access from native host state.

Bind `preview` to the existing `gisDataPreview` service and `validator` to `gisSchemaClean`. Host calls `ctx.gisMetadataIndex.refreshPreview(path, execution)` or `refreshValidation(path, layer, execution)` with native Session identity, workspace root and signal. Acquisition invokes the producer itself; there is no API accepting caller metadata, receipts, trusted flags or arbitrary GIS SQL. These host methods are deployment APIs, never model Tools. Missing adapters return `NOT_IMPLEMENTED`.

Required positive integer budgets: `maxRecords` (at most 10000), `maxIndexBytes`, `maxRecordBytes`, `maxSessions` (at most 1000), `maxSessionOperations`, `maxSessionHashBytes`, `maxSourceBytes` (at most 16 MiB), `maxQueryHashBytes`, and `timeoutMs`. A reasonable small deployment uses 32 records, 1 MiB index, 64 KiB records, 16 Sessions, 200 operations per Session, 1 GiB cumulative Session hashing, 1 MiB sources, 32 MiB per-query hashing, and 30000 ms deadlines. Larger sources are refused; producer limits are never expanded. Session budgets reserve a full source allowance on each read including failed reads; they reset only with Plugin disposal. No persistence, eviction, scan, daemon or listening port is introduced.

## Query and semantics

The Tool derives scope from the native Session. Optional `text`, `format`, `crs`, `fieldName`, and `geometryType` filters accept at most 128 characters. `limit` is 1–100, default 50; cursor is at most 512 bytes. Fields and geometry filters only match reported facts. Results are sorted by relative path and scoped record id. Returned records include `recordId`, `indexedAt`, source SHA-256, format, layers, explicit coverage, and producer identity.

Preview acquisition retains exact reported feature counts, reported extents, CRS and raster dimensions/bands where available. Thumbnail finite range is explicitly **sampled**, never a dataset-global statistic. Missing fields, geometry type, raster data type, geotransform and unknown no-data meaning stay explicit; no guessing. Schema validation supplies bounded exact counts, fields, CRS and geometry type for one named layer, with unknown extent. Refresh replaces that path's prior projection instead of merging inconsistent producer facts. Failed refresh removes prior facts. Preview producer version/backend version are unknown; validator versions come from its result. Acquisition is explicitly `direct-host-service`: validator call id is host correlation, not a persisted Tool receipt. Preview preserves the producer's hash-matched upstream source call id and QC when available, otherwise null. Neither id confers permission or claims that acquisition itself was a persisted Tool invocation.

Queries parse no GIS format. They reauthorize and hash authorized source bytes through a bounded identity check; missing, changed, revoked, symlinked and active-journal sources are removed before results. The current identity backend requires Linux `/proc/self/fd` verification before reading an opened file; other platforms return `NOT_IMPLEMENTED`. SHA-256 denotes bytes, not a path's access rights. Stable pages bind signed opaque cursors to scope, filters, limit and index revision; mutation invalidates prior cursors as `STALE_CURSOR`. Tampering and scope/filter mismatch return `INVALID_CURSOR`. Revision is global to this Plugin instance; another Session's mutation may invalidate a cursor but cannot disclose its records. Queries exceeding hashing budgets fail rather than return partly validated pages. Access and bytes may change after the final check; no transaction across external files or authorization providers is claimed.

Only one operation runs at a time; overlapping requests return `BUSY`. Cancellation and disposal propagate signals, await the trusted producer and prevent publication. Adapters must cooperate with cancellation; hostile callbacks cannot be forcibly terminated. Errors are redacted stable `GIS_METADATA_INDEX:*` codes. Source files are never mutated by the index. Producer parsing and sandbox ownership remain with existing services. Record/index byte budgets include retained identity and timestamp wrappers, with a small conservative serialization reserve.

## Model Experience

One discoverable query Tool adds a fixed parameter/description cost. Results contain at most 100 metadata records per call; bounded record/index budgets also bound serialized output, but CRS and field lists can still be verbose. Use narrow filters and smaller pages to reduce model tokens. Cursors are bound to the requested filters and limit; unchanged query prefixes are stable within one snapshot. `indexedAt` remains stable until refresh, while snapshot ids and cursors change on mutation, affecting reusable KV-cache prefixes. Host acquisition is never exposed as a model ability to claim trusted provenance.

## Known Limitations and Deferred Work

GPKG preview caps remain 2000 features, 40000 vertices and 8 layers. Feature pagination, large-layer inspection and global raster statistics are `NOT_IMPLEMENTED`. Index recovery is in-memory only. Linux is the verified platform. Full Loader/profile composition, PluginManager/Registry installation and formal host integration belong to the parent integration gate and are not certified by the package-local tests. This package adds no root aggregate registration or shared configuration. A deployment must supply real Session authorization and cooperating producer services; enabling the disabled patch alone is insufficient.

## Verification

Run the task-provided Python with `-B -m pytest -p no:cacheprovider -q packages/gis/metadata-index/tests`. For independent packed validation: `python test-isolated.py --host /absolute/built/host --output /absolute/task/output --python /absolute/python`. Python must have GDAL/OGR and Pillow. The runner copies the candidate into its own temporary instance, builds strict declarations and JS using read-only host tools, packs and installs the tarball offline with a local zod tarball, links explicit native peers, and invokes the registered Tool through the real native executor. It writes evidence only under its output and removes its instance. No dependency installation from network or root-lock edits occur.

Integration reads the existing public D1 GDAL `byte.tif` and D2 Natural Earth/QGIS Luxembourg GeoJSON fixtures from sibling GIS packages; copies and GeoPackage conversion are test-local. Fixture URLs, licenses and exact hashes live in those packages' `sources.json`; generated conversion is a derived fixture, not a new public source. D1 is upstream test data and D2 is a generalized real boundary, neither survey-grade truth. Independent verifier needs the complete candidate repository and built native peers; public source redistribution review remains unverified as recorded by the source package. Synthetic test adapters are used solely for lifecycle failure cases and cannot be submitted to a public receipt-ingestion API.
