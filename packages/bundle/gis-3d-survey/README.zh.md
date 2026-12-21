---
description: "三维测绘工作台配置。"
kind: package-bundle
---

# 三维测绘工作台

[English](README.md) | 中文

## 概述

三维测绘工作台配置。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在工作区运行 `dsh --profile gis-3d-survey --no-open`。设置 `GIS_WORKSPACE_ROOT` 可选择其他部署根目录。

通过 `gis_set_active_tools` 选择 3D 工具。设置 `GIS_3D_DATASETS`、`GIS_3D_FRAMES` 和 `GIS_3D_SURFACES` 为部署批准的 JSON 表，以使用 CPU 转换。将 `GIS_3D_WEB_INPUTS` 设为获批的 GLB 输入，以使用 Web 查看器导出。

[组合清单](bundle.json)列出所选能力和技能。输入 `/skill-gis-environment-diagnosis` 可诊断环境。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`gis-3d-survey` 预设选择可用的工具和技能。

#### 令牌影响

选中的工具定义和技能描述占用提示词空间。

#### KV 缓存影响

更换预设可能改变可复用前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工作台面向 Linux。发布产物需要可写会话。
