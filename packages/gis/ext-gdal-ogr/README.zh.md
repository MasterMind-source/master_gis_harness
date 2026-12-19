---
description: "工作台组件 @deepseek-ai/dsh-gis-ext-gdal-ogr 的部署与使用说明。"
kind: package-reference
---

# GIS GDAL/OGR Provider 适配器

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-ext-gdal-ogr 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`gis_ext_gdal_ogr.run` 提供四个固定算法：栅格信息读取、GeoTIFF 转换、显式 EPSG 与重采样的栅格 Warp，以及将指定矢量图层写入新的 GeoPackage。

适配器使用 Linux 工作进程中的 GDAL。`python` 使用 Linux 绝对路径，`workspaceRoot` 使用宿主规范目录，在 Windows 上包含盘符。它拒绝任意 argv、SQL、表达式、URL/VSI 路径、任意驱动名和覆盖已有成果。成果发布前会重新打开并计算哈希。科学验证状态保持 `UNVERIFIED`。

- `gdal.info.raster` 读取本地栅格描述。
- `gdal.translate.raster` 写入新的 GeoTIFF，可选取波段。
- `gdal.warp.raster` 按指定的 EPSG 目标和重采样方式写入新 GeoTIFF。
- `ogr.translate.vector` 将指定的本地矢量图层复制到新 GeoPackage。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_gdal_ogr.run` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
