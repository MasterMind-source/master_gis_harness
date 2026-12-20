---
description: "将内嵌资源的 glTF 模型组合为可移植的本地场景。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-scene

[English](README.md) | 中文

## 概述

将内嵌资源的 glTF 模型组合为可移植的本地场景。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-3d-scene@0.1.0` registers `three_d.scene.compose`. It packages approved self-contained GLBs as ordered layers with local metre translations, visibility, and an initial camera. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested deployment uses Fedora x86-64 with CPython 3.14, Bubblewrap and GNU coreutils. The packaged standard-library worker runs offline.

Set a canonical absolute `workspaceRoot` and `inputs` approvals for `assets/<name>/scene.json`. Each approval gives the scene plan `path`, lowercase `sha256`, `frameId`, `source`, `sourceVersion` and `terms`. Add a `resources` list containing each relative GLB `uri`, lowercase `sha256`, `frameId`, `source`, `sourceVersion`, `terms`, `attribution` and `allowPackageCopy`. Composition requires explicit copy approval for every resource and a writable Session with a real `runs/` directory.

Calculate `scene_revision` as SHA-256 over compact UTF-8 JSON `[planSha256, ...sortedResourcePairs]` followed by one LF. Each pair is `[uri, sha256]`, sorted in ASCII URI order.

```json
{"schema_version":"1","scene_ref":"assets/site/scene.json","scene_revision":"<64 lowercase hex digits>","output_dir":"runs/site-scene"}
```

Use `schema_id` of `gis-harness/local-scene-plan@1.0` and a `frame` with `id` matching the approvals, `kind` of `LOCAL_UNREFERENCED`, `unit` of `m`, `upAxis` of `Z` and null horizontal and vertical datums. The `camera` supplies `positionM`, `targetM`, `upHint` and `verticalFovDeg`. Each ordered layer supplies a unique `id`, approved `resource`, `translationM` and Boolean `visible`. For placement, a consumer applies glTF Y-up to scene Z-up, then the supplied translation in local metres.

The closed profile accepts up to 128 layers and 64 GLB references in a 32 MiB input snapshot. The tool writes the versioned `scene.json`, a bounded `summary.json`, `receipt.json` and approved GLBs under `resources/`. Equal bytes use one SHA-256 filename, with all source attributions recorded in the scene manifest. The portable folder retains relative references after moving. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies a receipt if publication completed before cancellation settled. `OUTCOME_UNKNOWN` blocks the instance pending review.

打包前解码有限坐标点并检查索引引用。宿主依据视线方向核验相机基。完整 glTF 符合性与渲染器兼容性仍待评估。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Local scene composition

#### 模型可见内容

`three_d.scene.compose` returns the approved scene revision, local reference frame, layer and resource counts, validation scope, and scene and receipt references.

#### 令牌影响

Per-layer placement and resource attribution stay in the scene manifest. The tool response remains bounded as layers increase.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 输入限单场景的静态几何 GLB，二进制缓冲区必须内嵌。
