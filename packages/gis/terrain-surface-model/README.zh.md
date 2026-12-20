---
description: "工作台组件 @deepseek-ai/dsh-gis-terrain-surface-model 的部署与使用说明。"
kind: package-bundle
---

# GIS 地形表面量测

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-terrain-surface-model 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`terrain.surface_model` 是面向投影米制 DEM 的受管 GDAL 适配器，提供四个显式操作：

- `compare_surfaces`：严格同格网检查后计算表面 B 减表面 A，并输出差值 GeoTIFF 与统计量；
- `profile`：沿一个 GeoJSON `LineString` 进行最近像元剖面采样；
- `volume_to_plane`：相对于显式米制基准面计算填方、挖方和净体积；
- `interpolate`：仅在部署提供明确固定的 GDAL Grid 后端时启用，未固定时返回 `BACKEND_UNAVAILABLE`。

输入只接受受管 workspace 相对路径和无侧车文件的 GeoTIFF/GeoJSON。插件拒绝路径穿越、符号链接、地理坐标系、未知高程单位、旋转网格、表面网格不一致、有效域为空、隐式重采样和覆盖写出。输出在哈希及独立回读检查后原子发布。成功收据始终声明 `scientific_validation: "UNVERIFIED"`，不对数值精度或现场真值作认证。

Bundle 默认禁用；宿主必须提供绝对 Python 解释器、实测 GDAL 版本、可信 workspace 根和有界资源上限。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

地表工作进程申请一个 CPU 线程。工作流声明米制投影输入，并接收所选操作的地表成果收据。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `terrain.surface_model` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
