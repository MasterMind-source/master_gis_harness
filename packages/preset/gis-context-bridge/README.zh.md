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

启动器切换整合包时，若 Agent 正在执行手动上下文压缩等维护任务，宿主返回 `busy` 并立即恢复接收任务。冻结成功后，宿主拒绝新的维护任务，直至解除冻结。

对已授权会话，步骤前钩子将 RPC 核验后的选择快照作为数据写入上下文消息并记入日志。用户文本和附件名不能提供此类快照。

首次模型请求前，桥接器记录当前配置、整合包、分层工具、可调用技能与已授权文件。默认检查工作区根目录及 `assets/`、`inputs/` 下的直接文件。预览服务按可得信息提供首层几何类型、坐标参考系、栅格波段数和范围。缺失字段表示未知。部署方可按会话提供候选、观测和授权。

可设置 `maxBytes`（默认 4,096，范围 128–4,096）限制各上下文段的序列化字节数，`maxItems`（默认 8，范围 1–128）限制展示的工作区条目，`maxReferences`（默认 24，范围 1–128）限制检查的引用数，`snapshotBytes`（默认 32,768，范围 1–1,048,576）限制服务快照，`selectionTurnBytes`（默认 32,768，范围 1–32,768）限制单轮选择详情的序列化字节数。服务上限同时生效。`gisContextBudgetSchema` 解析这些设置，并校验 `historicalCodePolicy`。显式配置的桥接策略覆盖本存储中活动会话的循环策略，已选用其他预设的会话除外。模型请求、计量和摘要使用同一组阈值。省略时沿用循环或 Session 默认值。

每次模型请求都会记录当前 GIS 状态，包括不透明的工作区标识、已配置的 Profile 与整合包版本、实时获准的专题工具、选择版本，以及可用的工作流标识和审批摘要。状态会提示预算截断和专题工具变更。使用异步工作区授权时，宿主须提供同步的 `authorizeRequestState`，供每次模型请求核验。每次重试还会重新核验已准入的文件。文件授权被拒或无法当场确认时，清除工作区和选区内容。选区版本变化或缺失时，移除旧选区详情。数据所有者可通过 `readSelectionState` 与 `readWorkflowState` 更新或撤销标识。默认的选择版本在本轮结束时失效，收据摘要来自已核验的完成运行。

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
