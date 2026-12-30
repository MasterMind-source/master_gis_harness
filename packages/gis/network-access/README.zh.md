---
description: "计算设施在静态路网代价阈值内的可达节点。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-access

[English](README.md) | 中文

## 概述

计算设施在静态路网代价阈值内的可达节点。

## 目录

- [用法](#usage)
- [部署与合同](#deployment-and-contract)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

读取 `graph.gpkg` 的 `nodes` 图层，按设施位置和层级匹配节点。将该行的 `node_id` 传给 `facility.nodeId`。道路编号或占位值会导致 `FACILITY_UNKNOWN`。

`network.access` 计算单个已知设施节点出发或到达该设施时，各阈值内节点的最小静态代价。组合包条目默认停用，可独立于其他 GIS 插件运行。

<a id="deployment-and-contract"></a>
## 部署与合同

在受信任的 DSH profile 中启用组合包。设置可写 Session 的 `workspaceRoot`、独立只读的 `runtimeRoot`，可选设置 `timeoutMs`（500–15,000，默认 8,000）。在工作区创建 `runs/`。原生部署使用 Fedora Linux x86-64、CPython 3.14.5、SQLite 3.50.2、bubblewrap 和 GNU coreutils。以 pip 的 `--require-hashes --only-binary=:all: --target` 参数按包内 `lib/backend-requirements.txt` 安装运行时。原生安装文件锁定 [NetworkX 3.6.1](https://pypi.org/project/networkx/3.6.1/)。OCI 使用镜像内的系统包。工作进程接受 3.6.1 起的 NetworkX 3.x 正式版。回执记录实际加载的版本，该版本须与 Dijkstra 探针结果一致。

用 `graphManifest` 和 `graphManifestSha256` 引用常规文件 `assets/<graph>/manifest.json`。`gis-harness/network-graph@1.0` 图包声明同目录的 `graph.gpkg` 和 `qc.json`。worker 核对哈希、图身份、QC、米制投影元数据、节点与弧引用、弱连通分量和静态代价模型。图须声明 `EXPLICIT_NONE_DECLARED`，转向表为空且 `ALLOW` 掉头。

传入 `facility.nodeId`、`direction`、`thresholds`、`outputMode`、`limits` 和未占用的 `outputName`。`OUTBOUND` 求从设施出发的代价，`INBOUND` 求到达设施的代价。传入 1–32 个不同的正数阈值 `{value, unit}`，最大为 1e12，单位与图一致，可为米或秒。按 worker 浮点代价比较，等于阈值计入可达。设施节点代价为零。每个阈值的计数保留请求顺序。仅输出节点的模式为 `edges: NONE`、`coverage: NONE` 和 `mergeFacilities: false`。

GeoPackage 上限为 67,108,864 字节，清单和 QC 文件各限 64 KiB。`limits.maxVisitedNodes` 限制整图节点数，`limits.maxOutputNodes` 限制最大阈值的节点数，两者都取 1 至 24,000。输出总量另限 2 MiB，超过即拒绝。图中弧数最多 64,000。`limits.timeoutMs` 受部署墙钟时限约束。worker 禁网，同时执行一个调用，地址空间上限为 512 MiB，CPU 时间上限为 6 秒。

工具原子发布 `access.json`、`qc.json` 和 `receipt.json` 至 `runs/<outputName>/`。文件中的节点覆盖最大阈值，按代价、节点 ID 排序。代价不超过某阈值的节点均归入该阈值。收据绑定图、请求、后端和输出哈希。已有结果受排他发布保护，发布期间取消且发布已完成时返回 `OUTPUT_COMMITTED` 和收据引用。

<a id="dev-note"></a>
## 开发备注

无。

## 核验回读

可使用 assets 中经摘要锁定的清单，也可使用 runs 下已完成的建图清单。worker 根据有向弧核对可达节点代价。将 edges 设为 FRACTIONS 可按原弧方向输出网络等时区间，弧上代价按均匀分布计算。各阈值共用节点和区间预算。返回的核验事实绑定到 access.json。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 可达性摘要

#### 模型看到什么

结构化结果包含设施节点、方向、各阈值计数，以及结果和收据引用。节点清单和代价保存在结果文件。

#### Token 影响

工具返回随阈值数增加，最多 32 项。节点行保留在文件中。

#### KV 缓存影响

工具沿用常规 Session 历史，无需调整缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具接收已确定的设施节点。坐标吸附、多设施、整弧或部分弧导出、覆盖面、转向限制和实时交通代价留待后续。工程检查覆盖图上可达性与产物完整性。实际通行规则与现实覆盖率仍未验证。
