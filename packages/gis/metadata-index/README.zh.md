---
description: "在会话权限和资源预算内检索 GIS 元数据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-metadata-index

[English](README.md) | 中文

## 概述

在会话权限和资源预算内检索 GIS 元数据。

## 目录

- [用法](#usage)
- [宿主配置](#host-setup)
- [查询与语义](#query-and-semantics)
- [验证](#verification)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Native Cordis metadata index for canonical II-A `gis-metadata-index`. This volatile MVP consumes existing bounded producers and exposes only `gis_metadata_index.query`. It neither registers `dataset.inspect` nor introduces `dataset.layer_summary`.

<a id="host-setup"></a>
## 宿主配置

Mount native Tools and executor services first, then mount this Plugin with explicit `Config`. `workspaceRoot` must be absolute. Supply a live `authorize(scope, relativePathOrNull)` callback: null checks the Session; each path checks current source permission. Session ids, workspace URIs, file names and source versions are never authorization credentials. The callback is trusted deployment code, must settle promptly, honor cancellation and derive access from native host state.

Bind `preview` to the existing `gisDataPreview` service. Bind `validator` as `{ service: ctx.gisSchemaClean, deployment }`, where `deployment` is the same frozen configuration object the trusted host used to mount that exact schema-clean service. Freeze it before mounting either service; do not reconstruct limits from model input, a result receipt, a separate profile or guessed defaults. The host owns checking this association, as it owns `authorize`. A frozen object prevents configuration drift; it does not authenticate an arbitrary service or a caller's claim. The existing producer exposes no per-request feature budget or verifiable configuration accessor. A host that cannot establish this binding must omit the adapter, which returns `NOT_IMPLEMENTED`.

Validation acquisition checks deployment bounds before calling `schemaValidate`: positive safe integer `maxFeatures` ≤2000, `maxFields` ≤128 and `maxFileBytes` ≤16 MiB, with the same workspace root. Missing, mutable or incompatible deployment facts refuse as `NOT_IMPLEMENTED`; there is no full-scan fallback. The shipped schema-clean configuration allowing 100000 features is incompatible and cannot be used for index acquisition. The producer's own configured preflight rejects oversized layers before feature iteration; output-size checks alone do not constrain producer work. The index independently hashes and limits source bytes before and after every producer call.

Host calls `ctx.gisMetadataIndex.refreshPreview(path, execution)` or `refreshValidation(path, layer, execution)` with native Session identity, workspace root and signal. Acquisition invokes the producer itself; there is no API accepting caller metadata, receipts, trusted flags or arbitrary GIS SQL. These host methods are deployment APIs, never model Tools. Direct programmatic mounting is required for the host callbacks; this package has no runtime Loader `Config` schema. The bundle patch inserts one disabled row; enabling that row does not supply authorization or trusted producer adapters.

Required positive integer budgets: `maxRecords` (at most 10000), `maxIndexBytes`, `maxRecordBytes`, `maxSessions` (at most 1000), `maxSessionOperations`, `maxSessionHashBytes`, `maxSourceBytes` (at most 16 MiB), `maxQueryHashBytes`, and `timeoutMs`. A reasonable small deployment uses 32 records, 1 MiB index, 64 KiB records, 16 Sessions, 200 operations per Session, 1 GiB cumulative Session hashing, 1 MiB sources, 32 MiB per-query hashing, and 30000 ms deadlines. Larger sources are refused; producer limits are never expanded. Session and per-query byte budgets charge actual bytes read, including reads from failed or postvalidation paths; each read is capped by source size, per-source cap and both remaining budgets. Session budgets reset only with Plugin disposal. No persistence, eviction, scan, daemon or listening port is introduced.

<a id="query-and-semantics"></a>
## 查询与语义

The Tool derives scope from the native Session. Optional `text`, `format`, `crs`, `fieldName`, and `geometryType` filters accept at most 128 characters. `limit` is 1–100, default 50; cursor is at most 512 bytes. Fields and geometry filters only match reported facts. Results are sorted by relative path and scoped record id. Returned records include `recordId`, `indexedAt`, source SHA-256, format, layers, explicit coverage, and producer identity.

Preview acquisition retains exact reported feature counts, reported extents, CRS and raster dimensions/bands where available. Thumbnail finite range is explicitly **sampled**, never a dataset-global statistic. Missing fields, geometry type, raster data type, geotransform and unknown no-data meaning stay explicit; no guessing. Schema validation supplies bounded exact counts, fields, CRS and geometry type for one named layer, with unknown extent. A path holds at most one preview and eight per-layer validations, deduplicated by method/layer, only for the exact same source SHA-256 and Session scope. The combined view retains reported preview extent and all validated layer fields; at most eight combined layers are allowed. Byte changes discard every older observation. Failed refresh, conflicting exact counts, format/source mismatch or exceeded combined byte/count budgets hide the old record rather than publish partial facts.

Each `projections` entry carries its own source hash, path, layers, facts and producer. Combined facts have no single `producer` field: preview owns its reported extent/raster facts; each validation owns its named layer's fields and findings. A preview refresh cannot overwrite a retained same-hash failed validation. `validation.validationStatus` preserves the actual producer `passed`/`failed` result, with bounded counts of field/geometry findings and failed rules, plus whitelisted finding kinds. Counts describe the producer's reported findings (geometry reporting is capped upstream), not a complete defect census. Raw diagnostics, feature identifiers, attributes and private paths are omitted. `scienceStatus` is always `UNVERIFIED`, including a passed structural validation.

Preview producer version/backend version are unknown; validator versions come from its result. Acquisition is explicitly `direct-host-service`: validator call id is host correlation, not a persisted Tool receipt. Preview preserves the producer's hash-matched upstream source call id and QC when available, otherwise null. Neither id confers permission or claims that acquisition itself was a persisted Tool invocation. Record/index byte budgets include both the combined facts and retained projection facts, so source history cannot bypass memory/output budgets.

Queries parse no GIS format. They reauthorize and hash authorized source bytes through a bounded identity check; missing, changed, revoked, symlinked and active-journal sources are removed before results. The current identity backend requires Linux `/proc/self/fd` verification before reading an opened file; other platforms return `NOT_IMPLEMENTED`. SHA-256 denotes bytes, not a path's access rights. Stable pages bind signed opaque cursors to scope, filters, limit and index revision; mutation invalidates prior cursors as `STALE_CURSOR`. Tampering and scope/filter mismatch return `INVALID_CURSOR`. Revision is global to this Plugin instance; another Session's mutation may invalidate a cursor but cannot disclose its records. Queries exceeding hashing budgets fail rather than return partly validated pages. Access and bytes may change after the final check; no transaction across external files or authorization providers is claimed.

Only one operation runs at a time; overlapping requests return `BUSY`. Cancellation and disposal propagate signals, await the trusted producer and prevent publication. Adapters must cooperate with cancellation; hostile callbacks cannot be forcibly terminated. Errors are redacted stable `GIS_METADATA_INDEX:*` codes. Source files are never mutated by the index. Producer parsing and sandbox ownership remain with existing services. Record/index byte budgets include retained identity and timestamp wrappers, with a small conservative serialization reserve.

<a id="verification"></a>
## 验证

Run the task-provided Python with `-B -m pytest -p no:cacheprovider -q packages/gis/metadata-index/tests`. For independent packed validation: `python test-isolated.py --host /absolute/built/host --output /absolute/task/output --python /absolute/python`. Python must have GDAL/OGR and Pillow. The runner copies the candidate into its own temporary instance, builds strict declarations and JS using read-only host tools, packs and installs the tarball offline with a local zod tarball, links explicit native peers, and invokes the registered Tool through the real native executor. It writes evidence only under its output and removes its instance. No dependency installation from network or root-lock edits occur.

Integration reads the existing public D1 GDAL `byte.tif` and D2 Natural Earth/QGIS Luxembourg GeoJSON fixtures from sibling GIS packages; copies and GeoPackage conversion are test-local. Fixture URLs, licenses and exact hashes live in those packages' `sources.json`; generated conversion is a derived fixture, not a new public source. D1 is upstream test data and D2 is a generalized real boundary, neither survey-grade truth. Independent verifier needs the complete candidate repository and built native peers; public source redistribution review remains unverified as recorded by the source package. Synthetic test adapters are used solely for lifecycle failure cases and cannot be submitted to a public receipt-ingestion API.

<a id="interaction-details"></a>
## 交互说明

One discoverable query Tool adds a fixed parameter/description cost. Its parameter definitions and descriptions are unchanged by projection merging. Results contain at most 100 metadata records per call; bounded record/index budgets also bound serialized output, but independently attributed projections repeat some facts and increase tokens. Use narrow filters and smaller pages to reduce model tokens. Cursors are bound to the requested filters and limit; unchanged query prefixes are stable within one snapshot. `indexedAt` remains stable until refresh, while snapshot ids and cursors change on mutation, affecting reusable KV-cache prefixes. Host acquisition is never exposed as a model ability to claim trusted source history.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_metadata_index.query` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- GeoPackage 预览上限为 2,000 个要素、40,000 个顶点和 8 个图层。
