---
description: "在当前 Agent 步骤中发现 GIS 能力。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-tool-discovery

[English](README.md) | 中文

## 概述

在当前 Agent 步骤中发现 GIS 能力。

## 目录

- [模型发现](#model-discovery)
- [宿主发现](#host-discovery)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="model-discovery"></a>
## 模型发现

同一目录条目可包含多个配方。应分别核对配方的运行条件，例如 SAGA v7 镜像仅提供 `grid_filter`。

GIS 工作台组合包挂载 `gis_discover_capabilities`，逻辑 ID 为 `gis.discover_capabilities`。受限的卡片列出已准入工具、候选能力与候选技能，以及来源新鲜度和后端就绪状态。每次调用使用原生 Agent 和当前步骤解析出的工具集。跨步骤查询时将 `catalogVersion` 作为 `expectedCatalogVersion` 传入。`snapshotRef` 标识当前步骤的视图。

`text` 字段按一个不区分大小写的子串筛选工具名称、技能名称、目录标签、扩展 ID、类型或标签。没有匹配结果时，缩短片段或省略该字段。两期影像查询会列出质量检查与变化检测。远程桌面查询通过 `qgisAlternative` 提示 `gis-pack-qgis` 中的无界面 QGIS Mode B，需单独核实准入和运行环境。候选状态描述目录设计。使用 `capabilities` 提供精确选择器，以判断能力已准入、待激活或存在缺口。对于待激活能力，用 `gis_set_active_tools` 按名称选择所需工具，到下一步再调用。QGIS 脚本和模型使用 `gis_ext_qgis_processing.run`，编解码器使用 `gis_format_decode`，其他算子使用 `gis_extension_run_operator`。卸载时服务拒绝新请求，取消在途读取并等待它们结束。

`approvedExtensions` 报告验证状态，并列出当前已启用的本地扩展卡片。该字段的 JSON 上限为 16 KiB，每张卡片最多有 16 个标签、16 个必填参数名和 16 个属性名。每个标签或名称最多占 128 个 UTF-8 字节。属性条目仅展示已声明的标准 JSON Schema 类型。应将卡片中的清单字段视为不可信数据。`catalogVersion` 涵盖验证状态与所有已验证扩展的两项快照摘要，包括未显示在卡片中的扩展。

精确查询使用同一份已验证清单，不受卡片筛选和数量上限影响。可用精确的扩展 ID 消除共享标签的歧义。官方索引不完整、扩展存储未通过验证或未配置，或者标签有歧义时，查询可能返回 `unknown`。只有确认缺失并返回 `missing` 才支持请求创建模式。

在 OCI 模式下，Doctor 检查 CPU 镜像。若 `gis-oci-sci` 镜像及其摘要仍需在执行时核验，精确查询 `map.statistics.chart` 或显式 `sci` 扩展会返回 `unknown`，原因为 `scientific-image-unverified`。OCI 沙箱降级或受阻时返回 `unavailable` 并附上 Doctor 原因。在原生模式下，图表依赖核心矢量和表格运行环境，并要求选中其所属制图包。显式 `sci` 扩展要求使用 OCI。

<a id="host-discovery"></a>
## 宿主发现

可选的服务补丁默认禁用。宿主 API `discover(agent, toolSet, request, signal)` 将步骤准入声明和最多 128 个已标注的工具取交集。每个标签提供 `name`、`schemaSha256`、`domain`、`capability`、`inputKind` 与 `outputKind`。用 `toolSchemaSha256` 对原生声明计算摘要。可按名称、精确分类和输入字段查询。每个工具在同一声明摘要下最多有 16 个不同的能力元组，匹配时保留元组内各字段的对应关系。按工具偏移量分页，每页 1 至 20 项。在新步骤中用 `reverify` 检查签名绑定和激活状态。候选项保留 `executable: UNKNOWN`。宿主参数 `expectedSnapshotRef` 仅验证同一步骤。发现能力不会授予调用权限。

宿主路由策略会在两个发现视图中筛选已映射的工具。更改路由选择后，之前的发现引用失效。

延迟工具在激活前仅作为候选。撤销后，准入结果不再列出这些工具。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

package.json 中的工作流声明将发现范围限定在当前 Session 的工具集，并将查询标记为只读。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_discover_capabilities` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
