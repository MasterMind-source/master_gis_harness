---
description: "工作台组件 @deepseek-ai/dsh-skill-gis-bundled 的部署与使用说明。"
kind: package-reference
---

# GIS 内置技能

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-skill-gis-bundled 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

Profile 以 bundled 优先级注册白名单允许的标准 Skill 目录。 项目 Skill 可以覆盖同名内置 Skill。 部署在仓库检出目录之外时，将 `GIS_SKILLS_ROOT` 设置为独立 Skill 根目录的绝对路径。

打包配置使用当前配置目录下的 `skills/` 子目录。可设置 `GIS_SKILLS_ROOT` 以选择其他技能安装目录。配置白名单决定可见的 GeoAI 技能。发现阶段读取技能名称和说明，技能工具在调用时读取全文。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-skill-gis-bundled` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
