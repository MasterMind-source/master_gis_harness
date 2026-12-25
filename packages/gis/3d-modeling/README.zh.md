---
description: "对三角形 OBJ 网格合并重合顶点并移除零面积面。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-modeling

[English](README.md) | 中文

## 概述

对三角形 OBJ 网格合并重合顶点并移除零面积面。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-3d-modeling@0.1.0` registers `mesh.clean_triangles` for approved geometry-only Wavefront OBJ. It merges vertices with identical XYZ, removes repeated-index and collinear triangles, and reports edge incidence. It has zero GIS plugin package, tool and service dependencies.

<a id="deploy-and-invoke"></a>
## 部署与调用

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested platform is Fedora 43 x86-64 with CPython 3.14, Bubblewrap and GNU coreutils. The worker uses the Python standard library and runs offline under Bubblewrap.

Enable the bundle with a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval supplies the local asset `path`, lowercase `sha256`, `source`, `sourceVersion`, `terms`, `coordinateFrame` and `coordinateUnit`. Use `UNSPECIFIED` where the approved source lacks coordinate metadata. The path and hash bind the approved file bytes. The Session needs workspace writes and a real `runs/` directory.

```json
{"input":"assets/site.obj","output":"runs/site-clean"}
```

The OBJ subset accepts UTF-8 comments, one optional object name before vertices, three decimal XYZ fields per `v` record, and positive one-based triangle references per `f` record. Vertices precede faces and the coordinates have up to nine fractional digits and absolute values up to 1,000,000,000. The profile accepts up to 50,000 vertices and 50,000 faces in 4 MiB. Exact matches retain the first vertex in file order. Surviving face order and winding, unreferenced unique vertices, and coincident nondegenerate faces are preserved.

Read `mesh.obj`, `summary.json` and `receipt.json` in the new run directory. Boundary, nonmanifold and same-direction shared edges are counted over surviving faces before and after welding. Coordinate frame and unit are copied from the deployment approval. Cancellation waits for worker exit. `OUTPUT_COMMITTED` points to the receipt when cancellation races publication. `OUTCOME_UNKNOWN` blocks the instance pending review.

工作进程重新读取 OBJ，核对精确十进制顶点与重映射后的面索引。摘要包含按已批准源单位计算的顶点范围。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Triangle cleanup

#### 模型可见内容

`mesh.clean_triangles` returns input and output counts, removal counts, edge incidence before and after welding, and references to the mesh, summary and receipt.

#### 令牌影响

The result size stays bounded as the mesh grows. Vertex and face records are stored in the OBJ product.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具只处理单个仅含几何数据的三角网格。输入范围不包括法线、UV 坐标、材质、负索引、混合对象、多边形面及科学计数法。工具不封闭孔洞、移除非流形边、推断地理配准、校验自相交、简化网格或生成 LOD，也不验证测绘精度。
