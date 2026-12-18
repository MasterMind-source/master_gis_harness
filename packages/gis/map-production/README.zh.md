---
description: "将本地 GeoTIFF 导出为固定版式或多语言专题 PNG，可叠加独立 QA 掩膜。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-production

[English](README.md) | 中文

## 概述

启用包内插件后，可将单波段 GeoTIFF 和本地 JSON 样式导出为 PNG。v1 使用固定版式，v2 可按毫米指定纸张。工具验证图像，并记录所有输入和已发布文件的 SHA-256。

## 目录

- [使用本包](#use-this-package)
- [发布与恢复](#publication-and-recovery)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

离线图册只传 `composite`。在 `inputs` 中按时间顺序提供两个单图层 WGS84 GeoPackage 或 GeoJSON 文件，在 `output` 中指定新 `.html`，在 `options` 中设置 `columns`、`rows` 和两个 `titles`。最多 64 幅，每幅并排显示相同范围，支持联动缩放、复位和点击查看属性。文件内嵌 SVG 和 JavaScript，卡片显示幅数、期数和要素数。

在 Linux 配置中启用 `gis-map-production`，提供本地子进程服务和 `trustedRoots` 下可写的会话工作区。配置 `python` 和 `qgisPrefix` 绝对路径、精确的 `qgisVersion`、`maxFileBytes`、`maxOutputBytes`、`memoryBytes`、`timeoutMs` 和保留字段 `maxZones`。后端需要 PyQGIS、GDAL、libseccomp 和支持 `O_TMPFILE` 的文件系统。v2 还需要 NumPy、Pillow、fontTools 及 `/usr/share/fonts` 下覆盖全部文字的字体。

提供 `raster`、`style`、`title` 和工作区内尚未使用的 `output` 路径。输入应为自包含的 .tif，采用以米为单位的本地 EPSG 投影坐标系，排除 3857。样式文件独立可用，无需加载其他 GIS 插件。

### 固定版式

省略 `layoutVersion` 即可将不超过 400 万像元的栅格导出为 1260 × 840 地图。标题和工作区根目录下的 .png 文件名须使用 ASCII。可选的 `overlay` 和 `overlayLayer` 指向同坐标系的 GeoPackage 图层。多边形仅绘制轮廓，保留底图颜色。

`schemaVersion: 1` 样式可使用 `upperBounds` 和 `classes`，也可使用 `breaks`、`labels` 和 `colors`。两种格式都要求 `noData`。恰好等于有限上界的值归入较低一级。

### 专题版式

设置 `layoutVersion: 2`，提供整数 `widthMm`（180–420）、`heightMm`（140–420）和 `dpi`（96–300）。页面每边最多 4800 像素，总量最多 1600 万像素。297 × 210 毫米纸张在 300 dpi 下输出 3508 × 2480 像素。标题、可选副标题 `subtitle`、图例单位 `unit` 及已有子目录内的 .png 路径均支持 Unicode。地图标注 WGS84 经纬网、坐标北、米制比例尺和 EPSG 编码。

`schemaVersion: 2` 样式包含 1–7 个递增的 `upperBounds`、比阈值多一项的有序 `classes`、逐类对应的互异正 UInt16 编码 `classCodes` 和 `noData`。各色块包含 `label` 和互异的 `#RRGGBB` 颜色。优先使用已验证的整数编码（默认 `rasterMode: codes`）。连续值模式 `values` 采用左闭右开区间，末级包含大于或等于最后阈值的全部值。

输入栅格须北向上、无旋转且不超过 800 万像元。NoData 透明，图例中以白色表示。同网格的 `qaRaster` 将值为 1 的像元标为灰色（保留 `#888888` 和标签 `质量异常`），包括底图为 NoData 的位置。零值和掩膜外的像元保留底图。分类计数对应叠加前的源栅格。

<a id="publication-and-recovery"></a>
## 发布与恢复

后端复制输入快照、解码核对 PNG 尺寸并复核源文件身份。PNG 和序列化回执各自满足 `maxOutputBytes`（上限 16 MiB）后才独占发布。`OUTPUT_SIZE`、`MISSING_GLYPH` 和 `LAYOUT` 均不会改动目标文件。可降低分辨率、安装覆盖所需字符的字体（如 Noto Sans CJK SC）或缩短标签。取消或进程故障后，先检查目标文件，再换名重试。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 地图导出

#### 模型看到什么

`map.produce` 返回文件身份、质检结果和版式元数据。v2 的 `map.thematic` 还列出字体家族、路径、字体索引、覆盖字符数、各级计数、QA 计数及各版块的像素矩形。

#### Token 影响

回执长度随标签和路径增长。栅格像元和 PNG 字节保留在文件中。

#### KV 缓存影响

工具调用和回执进入常规会话历史。插件不改变缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅固定版式支持矢量叠加。专题版式拒绝极端宽高比和五磅字号仍无法容纳的文字。调用方提供面积和占比标注。地图不提供法定审图或科学有效性认证。
