---
description: "组合 GIS 工作台的上下文与能力发现。"
kind: package-reference
---

# @deepseek-ai/dsh-gis-context-bridge

[English](README.md) | 中文

## 概述

组合 GIS 工作台的上下文与能力发现。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

对已授权会话，步骤前钩子将 RPC 核验后的选择快照作为数据写入上下文消息并记入日志。用户文本和附件名不能提供此类快照。

首次模型请求前，桥接器记录当前配置、整合包、分层工具、可调用技能与已授权文件。默认检查工作区根目录及 `assets/`、`inputs/` 下的直接文件。预览服务按可得信息提供首层几何类型、坐标参考系、栅格波段数和范围。缺失字段表示未知。部署方可按会话提供候选、观测和授权。

修订号覆盖文件版本、可见元数据、启用包、准入工具声明和技能。变化后替换模型可见的旧桥接消息，日志保留原始事件。授权失败时返回不含路径的拒绝提示。

整合包声明专题工具后，`gis_set_active_tools` 接受希望激活的完整延迟工具名称列表。桥接器为发起请求的 Agent 按需加载获准的库模块，并从下一步开始提供工具。传入空列表会触发 `gis/revoke-thematic-tools` 事件，立即拒绝新调用，并等待已开始的调用结束。

宿主可通过 `thematicActivation.pluginConfigs` 按目录 ID 提供配置，并通过 `thematicActivation.resolvePlugin` 解析已获准的模块导出。默认由 Profile 加载器解析导出。标记为需要独立开发授权的条目必须得到 `thematicActivation.hasSeparateAuthorization` 的明确授权。更新实时权限后，宿主可以等待受影响 Agent 的 `gis/revoke-thematic-tools` 事件处理完成，以撤销选择并释放挂载。

将 `GIS_DOCTOR_SNAPSHOT` 设为该 Profile 原子发布的 `gis-doctor --json` 报告的绝对路径。桥接使用报告的修改时间及所配置的 TTL，默认 60 秒。能力发现不返回过期的就绪值。MCP 工具必须同时通过 Profile 白名单检查并处于注册状态。技能可见性遵循工作台模型白名单与原生技能调用策略。

能力发现被取消时，桥接器会等技能查询结束且 doctor 文件关闭后再报告取消。发现插件卸载时也会等待这些清理工作完成。

桥接投影记录各次选择的事件位置。撤销授权时仅替换仍在会话表面中的对应消息。重放会从日志重建位置。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

记录的 `GIS workspace context` 消息列出当前资源和能力。

#### 令牌影响

清单从最多 24 个候选文件中选取至多 8 个，内容上限为 4,096 个 UTF-8 字节。

#### KV 缓存影响

可见修订不变时不追加消息。撤销工具时开启新的请求序列。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
