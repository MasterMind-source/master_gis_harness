---
description: "可审计的 Queen/Rook 邻接和带种子的全局 Moran 推断。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-stat-pattern

[English](README.md) | 中文

## 概述

可审计的 Queen/Rook 邻接和带种子的全局 Moran 推断。

## 目录

- [用法](#usage)
- [登记观测与权重](#approve-observations-and-choose-weights)
- [读回结果](#read-the-result)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件使用发布的 CPython 3.14 Linux x86-64 wheel 锁。用 `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.cp314-linux-x86_64.lock` 将依赖装入 Session 工作区外的独立目录。启用前把该规范绝对路径配置为 `backendRoot`。后端核验全部包版本和锁定文件身份。Host 使用原生本地子进程和 bubblewrap，隔离环境禁网，并只读挂载数据快照与 Python 依赖。在 `L1_OCI` 下，工作进程从 `gis-oci-cpu:v7` 内的 `/opt/venvs/stat-pattern` 加载并核验依赖。

<a id="approve-observations-and-choose-weights"></a>
## 登记观测与权重

在 `datasets` 中登记数据集 ID、工作区相对的 GeoPackage 路径、图层、唯一 ID 字段和允许参与分析的数值字段。Session 需要位于配置的 `workspaceRoot`。输入使用有限的二维多边形和唯一文本或整数观测 ID。Queen 使用精确共享顶点，Rook 使用精确共享边。数据准备应保持边界和顶点对齐。拓扑邻接使用原始坐标，无法确定 CRS 标识时收据保留 null。

也可以在 `datasets` 中登记 GeoParquet 路径。将已登记的 ID、路径、完整的 `gis_format_decode` 收据或简写 `geoparquet` 引用传给 `input_ref`。工具核验所提供的 SHA-256，并在 `decodedSources` 中记录引用。固定的离线镜像 `gis-oci-sci:v9` 为 PySAL 准备所选字段。插件配置可选填 `memoryTierGiB`（1、2 或 4）及 `stagingBytes`。使用获准的空间模式扩展时，调用 `gis_extension_run_operator` 并传入其公布的标签，例如 `stat.pattern`。

`spatial.weights.inspect` 报告计数、度数、连通分量、孤岛样例、图对称性和权重对称性。将 `row_standardize` 设为 false 可使用二元权重。`spatial.pattern.analyze` 对合格观测计算全局 Moran’s I。构建权重前先记录并排除无效几何和缺失或非有限的数值。重复 ID、孤岛、常数列或合格观测少于四个会阻断推断。

<a id="read-the-result"></a>
## 读回结果

输入显式的 32 位无符号种子，置换至少 99 次，默认 999 次。零假设在固定的合格观测邻接图上重排属性值。双侧伪 p 值统计相对解析零假设期望值的绝对偏差不小于观测偏差的置换次数，收据记录浮点并列容差。报告值为 `(extreme + 1) / (permutations + 1)`。全局只检验一个统计量，使用无多重比较校正。

可用未使用过的 `.json` 文件名作为 `output_name`，在已授权工作区发布收据。Host 回读暂存报告后执行无覆盖的原子发布。结构化结果包含收据哈希、源哈希、权重、后端版本和 QC。部署限制输入字节、要素数、顶点数、边计算量、置换次数、返回大小和时限。发布前取消时确认子进程退出并清理暂存。 [SDK 重放场景](../../../snapshots/sdk/gis-stat-pattern/snapshot.yml)

<a id="dev-note"></a>
## 开发备注

无。

## 核验回读

worker 核对稀疏矩阵及权重行，并独立计算 Moran 统计量的分子。将 missing_policy 设为 reject 可要求观测值和几何完整。请求文件时，会话回执将事实绑定到 JSON 产物。只读结果使用规范化的内存统计文档摘要。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 多边形空间关联

#### 模型可见内容

已启用的两个工具 schema、包含图或统计摘要的有界结果，以及按请求发布的收据路径。

#### Token 影响

工具返回有界结果，要素几何、原始观测值及置换数组保留在计算边界内。

#### KV 缓存影响

启用的 schema 加入请求工具集合，结果进入正常工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 首版覆盖精确 Queen、Rook 邻接和全局 Moran 推断。局部 Moran、Gi*、距离权重、KNN、KDE、空间回归和栅格热点留待后续。使用时需结合研究对象核对观测单元、边界效应、权重选择和置换交换性假设。运行范围为已发布锁的 CPython 与平台。把 `DSH_GIS_STAT_BACKEND_DIR` 指向已安装的后端目录可运行无密钥重放场景。
