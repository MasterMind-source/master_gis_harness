---
description: "遥感工作台配置。"
kind: package-bundle
---

# 遥感工作台

[English](README.md) | 中文

## 概述

遥感工作台配置。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在工作区运行 `dsh --profile gis-remote-sensing --no-open`。设置 `GIS_WORKSPACE_ROOT` 可选择其他部署根目录。

读取及汇总本地栅格数据。将 `GIS_RS_APPROVED_ASSETS` 设为获批反射率数据的 JSON 表，以启用光谱分析。

[组合清单](bundle.json)列出所选能力和技能。输入 `/skill-gis-environment-diagnosis` 可诊断环境。

通过 `gis_set_active_tools` 选择光谱和专题工具。使用 `GIS_RS_THEMATIC_INPUTS` 配置获批的专题输入，以目录中的插件 ID 为 JSON 对象键。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`gis-remote-sensing` 预设选择可用的工具和技能。

#### 令牌影响

选中的工具定义和技能描述占用提示词空间。

#### KV 缓存影响

更换预设可能改变可复用前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工作台面向 Linux。发布产物需要可写会话。
