---
description: "使用 PyQGIS 放置和核验地图标注，并导出可复用的标注 QML。"
kind: package-bundle
---

# GIS 地图标注

[English](README.md) | 中文

## 概述

在一次 PyQGIS 渲染中统一放置点、线和面图层的标注。导出核验通过的 PNG 预览和各图层的原生标注 QML。

## 目录

- [用法](#usage)
- [标注放置](#label-placement)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在受信任且可写的工作区启用随包提供的插件条目。配置 `python`、`qgisPrefix`、`qgisVersion`、`trustedRoots`、`maxFileBytes`、`maxOutputBytes`、`memoryBytes` 和 `timeoutMs`。沙箱需要 QGIS 3.44 或更新版本、GDAL 和字体。每次调用使用独立的 Qt 和 QGIS 目录。

调用 `map.labeling.render`，传入本地矢量图层绑定、EPSG 预览范围、像素尺寸、DPI，以及新的 `runs/name`。在 Linux 上，宿主会按需创建 `runs/`。在 `style` 中绑定渲染器 QML，在 `labelingQml` 中绑定标注 QML。工具一并发布预览和核验后的 QML。工作进程拒绝预览时，宿主会报告固定的错误代码、阶段和原因。

<a id="label-placement"></a>
## 标注放置

每个图层可使用一个字段样式或至多 16 条规则。规则比较属性与字面值，可用 `ELSE` 收尾。只设障碍权重的图层提供避让要素。空间有限时，优先放置高优先级标注。间距、偏移和沿线重复距离以毫米计。预览报告已放置及因空间冲突等原因未放置的标注。

使用曲线模式让标注沿线放置。可选缓冲区提供可配置的光晕。直线标注可按指定字符换行，也可加底色或绘制引线。Qt 依次尝试已安装的首选字体、中日韩（CJK）字体和无衬线字体。预览核验会拒绝标注占用区域重叠或所选字体无法显示的中日韩文本。

<a id="dev-note"></a>
## 开发备注

包提供 `LabelingLayer`、`LabelStyle`、`LabelPreview` 及其模式供制图调用方使用。调用方可将 `qmlFiles[].path` 作为 [地图图册](../map-atlas/README.zh.md) 的 `labelingQml`。导入器检查静态 UTF-8 XML，再从带版本的数据配置重建原生标注设置。

制图流程复用同一套原生标注占用区域，计算与其他标注相交的已落位标注占比。同一曲线标注的多个分片按一个标注计数。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`map.labeling.render` 的 GIS v2 回执包含预览尺寸、已放置和未放置的标注数、重叠核验结果，以及导出的 QML 路径和哈希。

#### 令牌影响

每个 QML 文件在响应中增加一条元数据记录。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 导入支持本工具生成的带版本标注配置。标注落位和可用字形取决于数据、视口和工作进程中安装的字体。
