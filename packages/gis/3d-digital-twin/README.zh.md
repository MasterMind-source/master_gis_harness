---
description: "将已授权的离线观测按截止时间映射为数字孪生对象状态。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-digital-twin

[English](README.md) | 中文

## 概述

将已授权的离线观测按截止时间映射为数字孪生对象状态。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-3d-digital-twin@0.1.0` registers `three_d.twin.project_state`. It maps approved, numeric SensorThings-shaped observations onto stable object/state keys at an explicit event-time cutoff. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested backend uses Fedora x86-64, CPython 3.14, Bubblewrap and GNU coreutils. The standard-library worker runs offline.

Set a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval gives `mappingPath` as `assets/name/mapping.json`, lowercase `mappingSha256` and `observationsSha256`, `mappingVersion`, `source`, `sourceVersion` and `terms`. The approved sibling file is `observations.json`. Calculate `bundle_revision` as SHA-256 over compact UTF-8 JSON `[mappingSha256,observationsSha256]` followed by one LF. Use a writable Session and an existing `runs/` directory.

```json
{"schema_version":"1","mapping_ref":"assets/tide-gauges/mapping.json","bundle_revision":"<64 lowercase hex digits>","as_of":"2024-01-15T00:37:00Z","output_dir":"runs/gauge-state"}
```

The mapping uses `schema_id` of `gis-harness/twin-mapping@1.0`, the approved `mappingVersion`, `observationProfile` of `sensorthings_numeric_as_of_v1` and up to 128 `bindings`. Each binding declares `streamId`, `objectId`, `stateKey`, `unit`, `datum` and `maxAgeSeconds`. Stream IDs and object/state key pairs are unique.

The observation page is a closed JSON object with a `value` array of up to 25,000 records. Each record has a string `@iot.id`, scalar `phenomenonTime`, numeric `result`, expanded `Datastream` containing its string `@iot.id`, and `parameters` with `qualityCode`, `unit`, `datum` and optional comma-delimited source flags. Times use UTC or explicit numeric offsets and support up to six fractional digits. Units and datums must match their binding exactly. Numeric results within the profile retain exact decimal values in the projection.

For each state, the tool uses the latest VERIFIED reading at or before `as_of`. Equal normalized observation identities collapse. Conflicting payloads for the same identity reject the batch. Distinct eligible observations at the latest instant agree on a value or produce a CONFLICT state with the count and sampled IDs. A selection is CURRENT through its configured freshness limit, then STALE. States without eligible observations are MISSING. The projection uses event time, independent of input order and API retrieval time.

Read `projection.json`, `summary.json` and `receipt.json` in the new result directory. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies the receipt if the atomic publication completed before cancellation settled.

回读按微秒精度核对归一化截止时间及每项入选观测的时龄。映射必须明确声明单位和基准。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### As-of state projection

#### 模型可见内容

`three_d.twin.project_state` returns the selected time, mapping version, bounded observation and status count summaries, and projection and receipt references.

#### 令牌影响

Observation details and tied identifiers stay in the projection artifact. Response size remains bounded across batches.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 只支持离线数值批次，未覆盖持续接入或断线恢复。
