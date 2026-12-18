---
description: "工作台组件 @deepseek-ai/dsh-gis-map-layout 的部署与使用说明。"
kind: package-bundle
---

# GIS 专题图出图

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-map-layout 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`map.export_layout` 将分区均值渲染为 1260 × 840 PNG，图中显示分级图例、米制比例尺、波段和 EPSG 标识。传入统计时使用的 GeoPackage，可选传入 Session 相对本地 `.json` 样式，以及`raster.zonal_statistics` 生成的 JSON、同一图层和分区 ID 字段、报告中的波段及新 PNG 文件名。省略样式时使用固定基线（1.5、2.5 和 NoData）。样式必须是 schemaVersion 1 的纯 JSON 对象，含 1–3 个递增上界、2–4 个分类和 NoData；制图前校验标签、颜色、文件哈希和分区 ID。

固定分级包括 ≤ 1.5、(1.5, 2.5]、> 2.5 和无数据。GeoPackage 需要使用米制 EPSG 投影坐标系，并包含有效的二维多边形或多面。输入为工作区中的独立本地文件。

启用插件需要配置系统 Python、QGIS 安装前缀、实测 PyQGIS 版本、允许的工作区根及资源上限。后端需要 Linux、GDAL、libseccomp 和支持 `O_TMPFILE` 的工作区文件系统。制图回执记录输入及输出 SHA-256，供项目关联与成果交付使用。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-map-layout` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
