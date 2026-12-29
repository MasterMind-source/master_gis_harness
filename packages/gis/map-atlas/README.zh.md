---
description: "使用 PyQGIS 按覆盖要素导出地图图册并核验页面清单。"
kind: package-bundle
---

# GIS 地图图册

[English](README.md) | 中文

## 概述

为每个选中的矢量要素导出一个地图页。每页包含固定索引图，标出当前主图的范围。

## 目录

- [用法](#usage)
- [图册导出](#atlas-exports)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在受信任且可写的工作区启用随包提供的插件条目。配置 `python`、`qgisPrefix`、`qgisVersion`、`trustedRoots`、`maxFileBytes`、`maxOutputBytes`、`memoryBytes` 和 `timeoutMs`。工作进程在 GIS 沙箱中使用 PyQGIS 和 GDAL，并使用独立的 Qt 和 QGIS 目录。

调用 `map.atlas.export`，指定新的 `runs/name`。在 Linux 上，宿主会按需创建 `runs/`。绑定本地 GeoJSON、GeoPackage 要素表或 GeoTIFF 图层。指定矢量覆盖图层、以毫米为单位的纸张和图框、共用的 EPSG 坐标系，以及能容纳各页主图的索引范围。线和面覆盖要素可按边距缩放，所有几何均可使用固定比例尺。可选的名称图框绘制页名。

可按属性与字面值的比较结果筛选要素。指定确切字段排序，或按要素 ID 排序。页名表达式可拼接属性与字面值。文件名使用从 1 开始的页号，清单保留重复或多语种页名。

<a id="atlas-exports"></a>
## 图册导出

在 72–600 DPI 下选择 PNG、TIFF、GeoTIFF、PDF、SVG 或 GeoPDF。GeoTIFF 在整页影像中嵌入主图的变换和坐标系。PDF 和 SVG 保留渲染器支持的矢量几何和文本。GeoPDF 使用 ISO 地理参考，且 GDAL 必须能以请求的坐标系打开。GeoPDF 驱动不可用时返回能力错误。

请使用已关闭且无活动事务附属文件的 GeoPackage。工具在规划和导出时核对相同的输入字节，并在发布目录前检查所有输出。`atlas.json` 记录每页的页序号和要素 ID，以及各文件的相对文件名、格式、字节数和 SHA-256。清单按请求顺序列出文件。

<a id="dev-note"></a>
## 开发备注

使用 `AtlasSpec`、`AtlasLayer`、`AtlasManifest` 和导出的 schema 准备输入及读取结果。`atlasSpecSchema` 可独立校验图册规格。工具将 `spec` 声明为必填参数。图册图层绑定接受[地图样式](../map-styling/README.zh.md)和[地图标注](../map-labeling/README.zh.md)生成的 QML。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`map.atlas.export` 的 GIS v2 回执包含清单哈希、页数、文件数、DPI、索引图和通过核验的 GeoPDF 数量。

#### 令牌影响

响应随页数和文件格式数增长。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 每次导出最多 24 页，每页最多 2500 万像素。矢量导出保留原有栅格内容。SVG 文本使用查看器已安装的字体。
