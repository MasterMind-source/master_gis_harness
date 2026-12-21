---
description: "工作台组件 @deepseek-ai/dsh-gis-dev-authoring 的部署与使用说明。"
kind: package-bundle
---

# GIS 开发与编写

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-dev-authoring 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此配置提供六项技能，供开发和审查地理工具、技能、清单、资源包、MCP 集成与路由。用户可主动调用环境诊断。

在可信启动环境中设置 `GIS_AUTHORIZE_GEOAI_DEV=1`，授予开发创作与 GeoAI 工具选择权限。执行 GeoAI Python 仍需针对每次调用独立审查。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`gis-dev-authoring` 预设选择可用的工具和技能。

#### 令牌影响

选中的工具定义和技能描述占用提示词空间。

#### KV 缓存影响

更换预设可能改变可复用前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工作台面向 Linux。发布产物需要可写会话。
