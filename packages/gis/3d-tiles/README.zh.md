---
description: "校验本地三维瓦片引用与笛卡尔坐标包围盒。"
kind: package-bundle
---

# 本地三维瓦片资源闭包与包围盒

[English](README.md) | 中文

## 概述

校验本地三维瓦片引用与笛卡尔坐标包围盒。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`gis-3d-tiles@0.1.0` 注册 `three_d.tiles.validate`。仅校验显式 3D Tiles 1.1 树的已批 GLB 引用、解码后的三角形位置与子盒包含关系。无其他 GIS 插件依赖。

<a id="deploy-and-invoke"></a>
## 部署与调用

使用 DSH 0.2.2-rc.1 的 Session、工具、沙箱策略及本地子进程服务。在 Fedora 43 x86-64 上用 CPython 3.14、Bubblewrap 和 GNU coreutils 离线运行。

配置规范绝对路径 `workspaceRoot` 及 `inputs`。每项提供 `path`（`assets/<name>/tileset.json`）、小写 `sha256`、含相对 `uri` 与小写 `sha256` 的 `contents`、`source`、`sourceVersion`、`terms` 和 `frameId`。使用本地无地理配准米制框架、可写 Session 和已有的 `runs/`。

将清单摘要与按 URI 的 ASCII 顺序排列的资源对写为紧凑 JSON 数组 `[tilesetSha256, ...sortedContentPairs]`，每对为 `[uri, sha256]`。追加换行 LF 后以 UTF-8 字节的 SHA-256 作为 `tileset_revision`。

```json
{"schema_version":"1","tileset_ref":"assets/site/tileset.json","tileset_revision":"<64 lowercase hex digits>","profile":"explicit_local_glb_bounds_v1","output_dir":"runs/site-check"}
```

只支持 REPLACE 空父节点与每叶独立 GLB、正半长轴对齐盒和瓦片平移。先应用静态节点变换，再将 Y 向上转为 Z 向上，盒容差一微米。上限为 128 瓦片、从根计深度 8、64 个 GLB、合计 32 MiB。

从新目录读回 `report.json`、`summary.json` 和 `receipt.json`。取消时等待进程退出。遇 `OUTPUT_COMMITTED` 查回执，遇 `OUTCOME_UNKNOWN` 暂停并核查。

清单与各 GLB 的 JSON 分别限 256 KiB。单个 GLB 限 8 MiB。位置记录与三角形累计各限 20 万。POSITION 极值须与变换前解码的单精度值相符。几何误差逐级不增且叶节点为零。闭包仅限批准清单，不枚举工作区其他文件。

报告包含累计平移后的整体内容范围。解码后的坐标超出声明局部框架中的 ±10,000,000 米时，校验失败。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 本地瓦片校验

#### 模型可见内容

工具返回计数、版本、坐标框架、校验范围及报告和回执引用。

#### 令牌影响

摘要只返回有限计数，每项边界保存在报告中。

#### KV 缓存影响

启用后增加一项工具声明，每次调用写入一份有限摘要。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 不覆盖完整规范一致性、源模型等价性、测量精度、有向盒、大地坐标、归档、外部或隐式瓦片树、纹理及元数据扩展、生成、LOD 构建、渲染或网络发布。
