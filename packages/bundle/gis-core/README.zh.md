---
description: "GIS core 工作台组合。"
kind: package-bundle
---

# GIS core

[English](README.md) | 中文

## 概述

GIS core 工作台组合。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在获准的工作区运行 `dsh --profile gis-core --no-open`。启动目录是默认部署根目录。可通过 `GIS_WORKSPACE_ROOT` 指定另一个规范化的绝对路径。

运行 `node scripts/gis-doctor/cli.mjs --profile gis-core --json` 检查后端就绪情况。Python 默认为 `/usr/bin/python3`，可通过 `GIS_BACKEND_PYTHON` 设置。[Cordis 补丁](cordis.patch.yml)列出后端版本、部署覆盖项及处理限额。

工作台面向 Linux。只读会话可使用读取类工具。发布输出需要使用部署根目录内的可写会话。

将 Skill 放入会话工作区下的 `skills/<name>/SKILL.md`。为仅用户调用的 Skill 设置 `disable-model-invocation: true` 和 `user-invocable: true`。[Bundle 成员清单](bundle.json)列出作用域内的 GIS 插件和可用 Skill。

核心配置提供本地矢量和栅格工具。专业制图包按需提供地图制作和制图合规工具。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`gis-core` 预设选择可用的工具和技能。

#### 令牌影响

选中的工具定义和技能描述占用提示词空间。

#### KV 缓存影响

更换预设可能改变可复用前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工作台面向 Linux。发布产物需要可写会话。
