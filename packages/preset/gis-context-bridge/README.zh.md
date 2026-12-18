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

工作台在系统提示段落中注册固定 GIS 规则。步骤前钩子为已授权 Session 选择有界事实。事实发生变化或从当前历史消失时，附加一条用户角色消息。部署方可提供可信的 Session 级候选与授权来源，以提供绑定文件修订的 CRS 和范围观测。没有观测时，这些字段标为未知。授权撤销会替换模型可见历史中的旧桥接消息，原始已提交事件仍保留在 Session 日志。

将 `GIS_DOCTOR_SNAPSHOT` 设为该 Profile 原子发布的 `gis-doctor --json` 报告的绝对路径。桥接使用报告的修改时间及所配置的 TTL，默认 60 秒。能力发现不返回过期的就绪值。MCP 工具必须同时通过 Profile 白名单检查并处于注册状态。技能可见性遵循工作台模型白名单与原生技能调用策略。

桥接投影记录各次选择的事件位置。撤销授权时仅替换仍在会话表面中的对应消息。重放会从日志重建位置。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-context-bridge` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
