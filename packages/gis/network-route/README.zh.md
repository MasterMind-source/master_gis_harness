---
description: "在授权的 GeoPackage 路网图中查找静态有向最短路。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-route

[English](README.md) | 中文

## 概述

在授权的 GeoPackage 路网图中查找静态有向最短路。

## 目录

- [用法](#usage)
- [部署与合同](#deployment-and-contract)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`network.route` 查找两个图节点 ID 之间的有向最短路。原生模式固定 NetworkX 3.6.1，v7 CPU 镜像固定 3.7。回执记录核验后的版本。路由使用米制长度或已登记的秒制静态通行代价。组合包条目默认停用，可独立于其他 GIS 插件加载。

<a id="deployment-and-contract"></a>
## 部署与合同

在受信任的 DSH profile 中启用组合包。设置可写 Session 的 `workspaceRoot`、独立的只读 `runtimeRoot`，以及可选 `timeoutMs`（500–15,000，默认 8,000）。在工作区创建 `runs/`。使用 Fedora Linux x86-64、CPython 3.14.5、SQLite 3.50.2、bubblewrap 和 GNU coreutils。以 pip 的 `--require-hashes --only-binary=:all: --target` 参数按包内 `lib/backend-requirements.txt` 安装运行时。worker 使用已核验的 NetworkX wheel 与 Python SQLite 模块。 [NetworkX 发行版](https://pypi.org/project/networkx/3.6.1/)

使用 `graphManifest` 和 `graphManifestSha256` 引用常规文件 `assets/<graph>/manifest.json`。`gis-harness/network-graph@1.0` 图包声明同目录 `graph.gpkg` 和 `qc.json` 的 SHA-256 与文件大小。GeoPackage 具备 `nodes`、`arcs`、`turns`、`source_map` 表和米制投影元数据。工具独立核对输入字节、图身份、声明计数、QC、弧方向、来源映射与代价，并在授权的 Session 工作区读取文件。

传入 `origin.nodeId`、`destination.nodeId`、`objective`、`limits` 和未占用的 `outputName`。目标支持 `length`、`m`、`length_m` 的组合，或 `time`、`s`、`cost` 的组合。两者均使用 `turnPolicy: REJECT_IF_PRESENT`。图须声明 `EXPLICIT_NONE_DECLARED`，转向表为空且 `ALLOW` 掉头。端点未知、不可达、转向状态未知或存在转向限制时返回错误。同一节点作为起终点时返回一节点、零弧、零代价。平行弧取代价最低项，代价相等时按弧 ID 和平行键排序。

GeoPackage 上限为 67,108,864 字节，清单和 QC 文件各限 64 KiB。整图节点数上限取 `limits.maxVisitedNodes` 和 24,000 的较小值，弧数最多 64,000。请求墙钟时限受部署超时值约束。worker 禁网、单调用并发，地址空间上限为 512 MiB，CPU 时间上限为 6 秒。

工具原子发布 `route.json`、`qc.json` 和 `receipt.json` 至 `runs/<outputName>/`。路径保留有序的原始弧 ID、平行键、来源映射、方向和代价。收据绑定源数据、图、后端和产物哈希。已有成果受排他发布保护。若取消请求到达时发布已成功，则返回 `OUTPUT_COMMITTED` 和收据引用。

<a id="dev-note"></a>
## 开发备注

无。

## 核验回读

可使用 assets 中经摘要锁定的清单，也可使用 runs 下已完成的建图清单。反向搜索独立于弧代价求和核对最优路径。结果与 receipt.json 将核验后的路径代价和弧数绑定到 route.json。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 路径摘要

#### 模型看到什么

结构化结果包含路径长度或静态时间、节点和弧计数，以及路径和收据引用。路径文件提供弧顺序和来源。

#### Token 影响

除数值摘要与引用长度外，返回大小与路径长度无关。

#### KV 缓存影响

路径工具无需调整缓存配置。摘要和引用进入常规 Session 历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具支持预打断有向图上单一起终点的路径。坐标吸附、途经点、建图、转向限制、时变交通、道路准入规则和路径几何导出留待后续。工程检查核对输入拓扑和代价的遍历，实际通行合法性、科学适用性和通行精度仍未验证。
