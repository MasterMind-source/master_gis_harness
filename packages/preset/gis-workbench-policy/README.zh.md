---
description: "工作台组件 @deepseek-ai/dsh-gis-workbench-policy 的部署与使用说明。"
kind: package-reference
---

# GIS 工作台策略

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-workbench-policy 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

预设在调用前检查工作区根目录与只读工具权限。只有开发配置可以用 `authoring` 启用源码试运行。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-workbench-policy` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
