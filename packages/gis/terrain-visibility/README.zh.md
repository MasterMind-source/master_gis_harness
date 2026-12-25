---
description: "工作台组件 @deepseek-ai/dsh-gis-terrain-visibility 的部署与使用说明。"
kind: package-bundle
---

# GIS 地形可视性

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-terrain-visibility 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

使用 `terrain.visibility`，通过 GDAL 3.11 的 `ViewshedGenerate` 根据 DEM 计算地形可视性。

选择下列操作之一。

- `viewshed`：输出 Byte GeoTIFF，像元值 `1` 可见、`0` 遮挡、`255` 未知。
- `line_of_sight`：输出 JSON，状态为 `visible`、`blocked` 或 `indeterminate`。

输入必须是工作区相对路径、单波段、自包含 GeoTIFF，并使用投影米制 EPSG CRS。Worker 拒绝地理坐标系、旋转网格、带比例/偏移的 DEM、不安全路径、符号链接、覆盖已有输出、网络访问和超出资源边界的请求。后端必须显式指定为 `gdal_viewshed`，不进行静默 GRASS fallback。

收据记录输入/输出哈希、网格身份、观察点和目标点地面高程、曲率/折光设置、后端版本及读回 QC。可视性是基于输入 DEM 与模型假设的结果，不代表现实安全或传播保证；科学验证仍未完成。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

通视工作进程申请一个 CPU 线程。工作流将观察点和可选目标点绑定到 DEM 的坐标参考系和米制单位。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `terrain.visibility` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
