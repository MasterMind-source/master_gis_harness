---
description: "工作台组件 @deepseek-ai/dsh-gis-terrain-derivatives 的部署与使用说明。"
kind: package-bundle
---

# GIS 地形派生

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-terrain-derivatives 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`terrain.derive` 调用 GDAL Horn 生成一份 Float32 GeoTIFF。传入工作区内的 `dem`、派生类型 `operation`（`slope` 或 `aspect`）、新文件 `output` 和高程米制声明 `vertical_unit_to_metre: 1`。

启用任务注册表和会话投影后，为已有 Agent 挂载工具时会检查其会话中断的地形任务。每个缺失的任务只生成一条标记为失败的恢复记录，保留原始 DEM 和输出文件。

输入为米制高程单波段 DEM，采用正北朝向、方形像元和米制投影坐标系。GeoTIFF 坐标系键须声明 EPSG 定义，或与唯一的 EPSG 定义完全匹配。输出保留网格和 CRS。坡度以度表示，坡向为从网格北顺时针量取的下坡方位角。平地坡向、栅格边缘和含无效像元的邻域输出 NoData（-9999）。

启用时需配置 Linux 系统 Python、GDAL、NumPy、libseccomp、实测 GDAL 版本及资源限制。工具回执记录输入和输出 SHA-256、网格、角度单位及回读检查。

确认水平和高程单位均为米。掩膜分块归一，读回时带一圈相邻像元。Horn 核验使用 GDAL 的 Float32 梯度精度，在正北两侧按环绕角距比较坡向。为中间双精度栅格预留磁盘空间，部署分别设置字节和像元预算。

可选的 `horizontal_crs` 和 `vertical_datum` 用于核对栅格坐标系及内嵌垂直基准。Worker 独立复算 Horn 邻域的角度和有效掩膜，并回读 GeoTIFF 核对。`gis.receipt.v2` 核验事实绑定到文件的 SHA-256。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### `terrain.derive` 回执

#### 模型看到的内容

`terrain.derive` 成功时返回输入与输出哈希、网格、角度单位和回读结果。原生工具失败时保留拒绝码，工作台据此引导纠正输入或暂停并等待复核。

#### Token 影响

启用工具会加入固定参数说明。每次调用追加 JSON 回执或错误，栅格像元保留在工作区。

#### KV Cache 影响

工具列表不变时可复用请求前缀。路径、哈希和检查结果只影响追加内容，停用工具会改变前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
