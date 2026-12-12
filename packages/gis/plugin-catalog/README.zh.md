---
description: "GIS 设计名录和原生宿主库存的只读视图。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-plugin-catalog

[English](README.md) | 中文

GIS 插件目录是可选的宿主服务。它读取与包一同发布的 108 项 canonical 设计，并分别显示包解析、Loader 状态和工具可见性。受信宿主需要查询时，可通过 DSH profile 启用默认禁用的 `gis-plugin-catalog` 条目。

## 查询

`ctx.gisPluginCatalog.listCatalog(query, view)` 支持文本、主分类、目录分类、设计状态和 Loader 状态筛选，按 canonical ID 排序，每页最多 100 项。下一页沿用相同查询条件和服务返回的游标。结果快照、筛选条件或服务实例变化时，需重新读取第一页。`getCatalogEntry(id, view)` 按 canonical ID 查询。原生调用方可在 `view` 中传入实际作用域、当前步骤的工具准入和取消信号。

包解析、Loader 激活和作用域内的工具可见性各自记录。宿主库存不可用时仍可查询包内设计，Loader 状态显示未知。工具所有权以已留档的注册证据为准，遇到作用域内同名覆盖时显示归属未知。每次查询重新读取宿主状态，输出保留限定的字段。

## Model Experience

### Host catalog

#### What the model sees

无。服务向原生宿主调用方提供只读目录视图。

#### Token effect

无。

#### KV Cache effect

无。

## Known Limitations and Deferred Work

包内记录设计名录摘要、物理包基线和注册证据摘要。输入变化时通过 `scripts/generate-catalog.py` 用协调器名录和已批准的宿主注册结果重新生成。首版提供目录分类和已留档工具名。完整七维标签、文件 URL 装载、预设专属装载行、Web 界面和启用操作留待单独验证。目录状态不授予执行权限，也不提供科学认证。
