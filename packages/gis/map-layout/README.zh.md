---
description: "使用 PyQGIS 将多图框地图渲染为 PNG 和可移植 QPT。"
kind: package-bundle
---

# GIS 专题图出图

[English](README.md) | 中文

## 概述

使用离屏 PyQGIS 编排主图、插图范围和由样式图层生成的图例，导出核验过的 PNG 和可移植 QPT。插件也提供固定分区统计版式。

## 目录

- [用法](#usage)
- [多图框版式](#multi-frame-layouts)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`map.export_layout` 将分区均值渲染为 1260 × 840 PNG，图中显示分级图例、米制比例尺、波段和 EPSG 标识。传入统计时使用的 GeoPackage，可选传入 Session 相对本地 `.json` 样式，以及`raster.zonal_statistics` 生成的 JSON、同一图层和分区 ID 字段、报告中的波段及新 PNG 文件名。省略样式时使用固定基线（1.5、2.5 和 NoData）。样式必须是 schemaVersion 1 的纯 JSON 对象，含 1–3 个递增上界、2–4 个分类和 NoData；制图前校验标签、颜色、文件哈希和分区 ID。

固定分级包括 ≤ 1.5、(1.5, 2.5]、> 2.5 和无数据。GeoPackage 需要使用米制 EPSG 投影坐标系，并包含有效的二维多边形或多面。输入为工作区中的独立本地文件。

启用插件需要配置系统 Python、QGIS 安装前缀、实测 PyQGIS 版本、允许的工作区根及资源上限。后端需要 Linux、GDAL、libseccomp 和支持 `O_TMPFILE` 的工作区文件系统。制图回执记录输入及输出 SHA-256，供项目关联与成果交付使用。

<a id="multi-frame-layouts"></a>
## 多图框版式

在同一包内插件条目中设置 `cartography: true` 启用 `map.layout.render`。将互异的逻辑 ID 绑定到本地 GeoJSON、非 WAL GeoPackage 要素表或 GeoTIFF 文件。可选样式为[地图样式插件](../map-styling/README.zh.md)生成的纯渲染器 QML。指定新的 `runs/name`。在 Linux 上，宿主会按需创建 `runs/`。

提供页面尺寸、DPI、标题和按顺序排列的图框列表，首个图框为主图。标题和元数据各使用一行可打印文字，字号为 5–48 磅。为每一整行文字预留足够空间。页面坐标采用毫米。各图框可以选择图层，并在自己的 EPSG 坐标系中指定有限范围。插图标出关联的主图范围。可选元素包括按样式图层生成的图例、格网及坐标标注、元数据、图廓、坐标北箭头和米制比例尺。比例尺要求主图使用以米为单位的投影坐标系。为动态图例和比例尺预留空间。诊断会区分图层读取失败、坐标系无效以及样式与图层的几何类型不匹配。

沙箱使用离屏 Qt 和独立的 XDG 及 QGIS 配置目录，读回核验 PNG 和 QPT 后一并发布。复用可移植 QPT 时，将 `spec` 换成 `template` 并重新绑定本地图层。导入工具先检查原生版式项和可移植版式规格，再重建版式。解析拒绝 DTD、外部实体、处理指令和可执行的 XML 内容。

<a id="dev-note"></a>
## 开发备注

印刷版式工作进程在冻结绑定不一致时返回 `OUTPUT_QC_FAILED`，在导出预算耗尽时返回导出阶段的 `RESOURCE_LIMIT`。参见[候选版式的发布与恢复](../map-production/README.zh.md#publication-and-recovery)。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`map.layout.render` 在 GIS v2 回执中返回 PNG 和 QPT 的哈希、解码后的图像尺寸和核验过的图框数量。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- QPT 导入支持本引擎生成的可移植格式。QPT 省略数据集路径，导入时需要重新绑定。
