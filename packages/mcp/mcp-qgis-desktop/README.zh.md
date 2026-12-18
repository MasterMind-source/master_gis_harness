---
description: "工作台组件 @deepseek-ai/dsh-mcp-qgis-desktop 的部署与使用说明。"
kind: package-reference
---

# QGIS MCP 连接器

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-mcp-qgis-desktop 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

连接器由代码配置，接收经审查的结构摘要、简短工具说明、服务指令策略、资源 URI 精确许可清单和执行授权器。使用 Cordis 工具注册表挂载。宿主负责路由选择，授予写入租约前须将每次调用解析为规范的目标标识。

路由表在宿主进程存续期间记录令牌与未知结果。释放目标供下一次写入前，应通过可信的目标读取核验前一次写入。

挂载宿主路由策略时，显式绑定会话、工具、提供方和规范资源。绑定控制发现、路径 A 准入及执行。PostGIS 模板只接纳固定读取操作。GeoServer 模板要求路由授权和发布令牌。可选的导入工具将具有固定摘要的 GeoPackage 复制到获授权会话，并返回供数据预览核验的收据。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-mcp-qgis-desktop` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
