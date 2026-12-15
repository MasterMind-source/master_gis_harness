---
description: "在当前 Agent 步骤中发现 GIS 能力。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-agent-tool-discovery

[English](README.md) | 中文

## 模型发现

GIS 工作台组合包挂载 `gis_discover_capabilities`，逻辑 ID 为 `gis.discover_capabilities`。受限的卡片列出已准入工具、候选能力与候选技能，以及来源新鲜度和后端就绪状态。每次调用使用原生 Agent 和当前步骤解析出的工具集。跨步骤查询时将 `catalogVersion` 作为 `expectedCatalogVersion` 传入。`snapshotRef` 标识当前步骤的视图。

## 宿主发现

可选的服务补丁默认禁用。宿主 API `discover(agent, toolSet, request, signal)` 将步骤准入声明和最多 128 个配置标签取交集。每个标签提供 `name`、`schemaSha256`、`domain`、`capability`、`inputKind` 与 `outputKind`。用 `toolSchemaSha256` 对原生声明计算摘要。可按名称、精确分类和输入字段查询。已有宿主参数 `expectedSnapshotRef` 仅验证同一步骤。发现能力不会授予调用权限。

宿主路由策略会在两个发现视图中筛选已映射的工具。更改路由选择后，之前的发现引用失效。
