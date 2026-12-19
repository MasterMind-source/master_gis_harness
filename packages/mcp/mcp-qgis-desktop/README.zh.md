---
description: "工作台组件 @deepseek-ai/dsh-mcp-qgis-desktop 的部署与使用说明。"
kind: package-reference
---

# QGIS MCP 连接器

[English](README.md) | 中文

## 概述

通过明确授权的 MCP 方法检查和编辑 QGIS 项目。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

使用 Cordis 工具注册表挂载连接器，并配置以绝对路径指定的 stdio 可执行文件和工作目录、经审查的结构摘要、工具说明、服务指令策略和资源 URI 精确许可清单。按 MCP 工具原名配置 `routeRevisions`，再通过 `mountRoutePolicy` 将每个工具绑定到获授权的会话、提供方和规范资源。缺少当前绑定的调用返回 `ROUTE_DENIED`。使用 Streamable HTTP 的部署须在挂载前迁移到可信的 stdio 适配器。

路由表在宿主进程存续期间记录令牌与未知结果。释放目标供下一次写入前，应通过可信的目标读取核验前一次写入。

PostGIS 和 GeoServer 服务模板自带固定的执行授权器。PostGIS 只接纳具名图层读取。GeoServer 要求有效的发布路由、精确的目标和写入令牌。导入工具将具有固定摘要的 GeoPackage 复制到获授权会话，并返回带版本的原生收据。预览时根据已保存的调用和结果核对会话、输出路径及 SHA-256。导入不授予交付权限。

使用 [`createQgisDesktopProtocol`](src/protocol.ts) 将桌面后端绑定到一个已认证的端点、会话和项目。版本 1 请求与响应覆盖项目检查、打开、保存及修订号、图层操作、QML、SLD 和基础符号化、布局元数据与导出，以及要素选择。请求和响应使用注册到 MCP 的方法名。

选择请求携带 `revision`、`layerId` 和 `dataDigest`。设置操作接收单个 `fid` 或 `fids` 数组。响应返回经核对的身份信息和选中 ID。超出 JavaScript 安全整数范围的 ID 使用十进制字符串。后端须在 Qt 线程执行操作时核验修订号、数据和路径。写入结果未知时，须通过可信方式回读项目，再替换分派器。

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

- 协议需要由桌面后端持有项目状态。连接器负责方法准入、参数和响应校验。
