---
description: "将本地 GeoTIFF 导出为固定版式或多语言专题 PNG，可叠加独立 QA 掩膜。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-production

[English](README.md) | 中文

## 概述

启用包内插件后，可将单波段 GeoTIFF 和本地 JSON 样式导出为 PNG。统一制图工具还能导出带样式的多图层版式与图集。v1 使用固定版式，v2 可按毫米指定纸张。工具验证图像，并记录所有输入和已发布文件的 SHA-256。

## 目录

- [使用本包](#use-this-package)
- [发布与恢复](#publication-and-recovery)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

离线图册只传 `composite`。在 `inputs` 中按时间顺序提供两个单图层 WGS84 GeoPackage 或 GeoJSON 文件，在 `output` 中指定新 `.html`，在 `options` 中设置 `columns`、`rows` 和两个 `titles`。最多 64 幅，每幅并排显示相同范围，支持联动缩放、复位和点击查看属性。文件内嵌 SVG 和 JavaScript，卡片显示幅数、期数和要素数。

启用 `gis-map-production` 时提供宿主 `trustedRoots` 下可写的会话工作区。即使宿主是 Windows，`python` 和 `qgisPrefix` 也须使用 Linux 工作环境的绝对路径。配置精确的 `qgisVersion`、`maxFileBytes`、`maxOutputBytes`、`memoryBytes`、`timeoutMs` 和保留字段 `maxZones`。后端需要 PyQGIS、GDAL 和 libseccomp。v2 还需要 NumPy、Pillow、fontTools 及 `/usr/share/fonts` 下覆盖全部文字的字体。

提供 `raster`、`style`、`title` 和工作区内尚未使用的 `output` 路径。输入应为自包含的 .tif，采用以米为单位的本地 EPSG 投影坐标系，排除 3857。样式文件独立可用，无需加载其他 GIS 插件。

### 固定版式

省略 `layoutVersion` 即可将不超过 400 万像元的栅格导出为 1260 × 840 地图。标题须为不超过 80 个字符的单行文字，图例标签最多 40 个字符。两者均可使用可打印的 Unicode 字符，PyQGIS 运行环境须具备覆盖所用字符的字体。请使用不含 QGIS 模板表达式的普通文字。`.png` 文件须位于工作区根目录，文件名须使用 ASCII。可选的 `overlay` 和 `overlayLayer` 指向同坐标系的 GeoPackage 图层，图层名须使用可打印的 ASCII 字符且不能含 `|`。多边形仅绘制轮廓，保留底图颜色。

`schemaVersion: 1` 样式可使用 `upperBounds` 和 `classes`，也可使用 `breaks`、`labels` 和 `colors`。两种格式都要求 `noData`。将 `locale` 设为 `zh-CN` 可用中文显示固定图例标题和页脚，默认为 `en`。恰好等于有限上界的值归入较低一级。

在地块制图场景中，从已安装的 map-production 包的 `lib/copy-starter.js` 加载 `copyStarterDataset(workspaceRoot)`。传入应用已授权写入的真实工作区绝对路径。该函数创建 `parcel-map-starter` 并返回其绝对路径。可通过第二个参数指定其他 ASCII 子目录名。目标已有文件、目录或符号链接时会拒绝复制。

已签名的样区目录包含 `entrances.gpkg`、`flood.gpkg`、`dem.tif` 和 `dem-style.json`。空间数据采用 EPSG:32654。对入口做 50 米非融合缓冲，与洪水区求交，再用 `map.produce` 将交集叠加到 DEM 上出图。将交集和 PNG 的生产调用 ID 传给 `gis.delivery.export` 的 `bundle-mixed-v1` 模式。新建的 `.zip` 文件名须以 ASCII 字母开头，扩展名前只可使用 ASCII 字母、数字、下划线或连字符。

### 专题版式

设置 `layoutVersion: 2`，提供整数 `widthMm`（180–420）、`heightMm`（140–420）和 `dpi`（96–300）。页面每边最多 4800 像素，总量最多 1600 万像素。297 × 210 毫米纸张在 300 dpi 下输出 3508 × 2480 像素。标题、可选副标题 `subtitle`、图例单位 `unit` 及已有子目录内的 .png 路径均支持 Unicode。地图标注 WGS84 经纬网、坐标北、米制比例尺和 EPSG 编码。

`schemaVersion: 2` 样式包含 1–7 个递增的 `upperBounds`、比阈值多一项的有序 `classes`、逐类对应的互异正 UInt16 编码 `classCodes` 和 `noData`。各色块包含 `label` 和互异的 `#RRGGBB` 颜色。优先使用已验证的整数编码（默认 `rasterMode: codes`）。连续值模式 `values` 采用左闭右开区间，末级包含大于或等于最后阈值的全部值。

输入栅格须北向上、无旋转且不超过 800 万像元。NoData 透明，图例中以白色表示。同网格的 `qaRaster` 将值为 1 的像元标为灰色（保留 `#888888` 和标签 `质量异常`），包括底图为 NoData 的位置。零值和掩膜外的像元保留底图。分类计数对应叠加前的源栅格。

### 统一制图

设置 `cartography: true` 可加载版式和图集流程并启用 `map.produce_cartography`。按绘制顺序绑定本地 GeoPackage、GeoJSON 和 GeoTIFF 图层，提供 `layout`、`atlas` 或两者，并指定新的 `runs/name` 目录。在 Linux 上，宿主会按需创建 `runs/`。任务失败后，已创建的父目录可能保留。版式输出 PNG 和可移植的多图框 QPT。覆盖图层驱动的图集可输出 PNG、TIFF、GeoTIFF、PDF、SVG 和 GeoPDF，具体取决于所配置的 GDAL 驱动能力。请使用已关闭且无活动事务附属文件的 GeoPackage。规划和导出核对相同的输入字节。

使用 `styles` 定义矢量和栅格渲染器，也可在单个图层绑定中使用 QML。声明式样式输出可复用的 QML 和一份合并 SLD。点符号 SVG 可从 `registryRoot` 下的资产注册表或内置目录解析。提供 `assetSnapshotDigest` 可复现资产选择。工作流中交互选择符号时也使用该工作流固定的摘要。

绘制按字段分级的矢量设色图时，将 `kind: "graduated"` 样式绑定到图层 ID，并指定其数值字段 `field`。省略 `values` 即可从冻结的源图层读取观测值。设置 `k`（1–12），并在 `symbols` 中为每个请求的等级提供一个符号。使用 `method: "quantile"` 或 `"equal"` 计算分级界限。使用 `"manual"` 时，`breaks` 须含 `k + 1` 个有限且严格递增的界限，覆盖 NoData 以外的观测值。直接提供 `values` 时还支持 Jenks 和标准差分级。单独调用 `map.styling.export` 时，计算分级需要具体的 `values`，手动分级需要显式的 `breaks`。

源字段含 NULL 时，字段驱动的样式默认添加灰色的 `No data` 图例项。可用 `noDataLabel` 或 `noDataColor`（`#RRGGBB`）自定义。该规则通过 QML 的 `IS NULL` 和 SLD 的 `PropertyIsNull` 匹配空值。对于从源图层读取字段的样式，`production.json` 和回执清单中的 `classifications` 记录 `layerId`、`field`、`method`、`breaks`、`classCounts`、`validCount`、`nullCount` 和 `nodataCount`。

渲染全球 `EPSG:4326` 矢量图层时，将 `layout.frames` 的首项设为 `role: "primary"` 和 `crs: "EPSG:8857"`（WGS 84 / Equal Earth Greenwich）。`extent` 使用米，例如 `[-17500000, -8600000, 17500000, 8600000]`。版式按图框的 CRS 渲染图层，所请求的 `layout.scaleBar` 使用千米。请为含 NULL 项的完整图例预留空间。

可通过图层的 `styleAsset` 引用注册表 QML，通过 `layoutTemplate` 取代 `layout`，也可在提供 `atlas` 时设置 `atlasTemplate`。引用接受 `assetId` 或 `asset_id`，并可用 `version`、`snapshotDigest` 或 `snapshot_id` 固定版本及快照。打印模板将生产图层按指定顺序绑定至每个地图框。图集模板使用单页，包含名为 `main` 和 `index` 的地图框。如需展示页名，需包含名为 `nameFrame` 的标签。图集参数提供覆盖图层、地图框位置、比例尺和页面尺寸。`production.json` 中的 `boundAssets` 记录实际使用的资产及摘要。

提供标注字段或规则，可选配字体和光晕，也可复用标注工具输出的可移植 QML。PyQGIS 在各图框中联合放置标注。印刷版式在发布前检查已放置标注的轮廓和中日韩字符覆盖，并为参与标注的矢量图层输出标注 QML。

应用点击回溯样式时，使用 `snapshot` 绑定 Studio 图层快照，在 `tweaks` 中提供完整选择 `{ revision, layerId, dataDigest, fid, fids? }`，并用 `target` 指定制图图层 ID。使用 `mode: feature` 替换选中要素的样式，或用 `mode: layer` 替换整个目标图层的样式。工作进程核验冻结源数据的摘要，并要求所选 FID 全部存在。请使用保持原样且已完成检查点的源数据、Studio 子图层及坐标系。原生微调 QML 记录实际应用的渲染器，声明式 SLD 记录基础样式。

工具在原生回读后原子发布整个目录，并在结果中记录有序文件哈希及 `gis.receipt.v2` 事实。输出总量受 `maxOutputBytes` 限制。回执将选择绑定到提供的 Studio 修订号和冻结数据。

视觉质检检查印刷版面 PNG 和每一页图集。抽样决定保留哪些预览。`atlasQaPolicy.mode` 默认为 `smart`，选取首页、中间页和末页，设为 `even` 可等距抽样。两种模式均受 `atlasQaPolicy.maxPages` 限制（1–24，默认 3）。`all` 模式保留全部预览，超过 24 页或质检预览与生产清单合计超过 128 KiB 时拒绝任务。清单记录覆盖率、逐页指标和预览哈希。用 `visualQa.maxRounds` 设置 1–3 轮，默认 3 轮。声明式页面存在边缘接触时，可在导出尺寸上限内依次尝试四边各加 1 毫米、2 毫米留白。回执记录每轮的 PNG 摘要、背景占比、边缘接触、亮度对比度和实际标注重叠率。生产清单和步骤回执元数据保留选中的产物、停止原因和触边位置。检查点事实包含数值测量结果和通过标志。通过条件为背景占比至多 99.5%、边缘无接触、对比度至少 1.5 且无标注重叠。达到通过条件或首次评分未改善时，基线质检停止。启用 `semanticQa.enabled` 后，宿主可授权一次图像评审和一次单页修订。`visualQa` 保留基线轮次和选中的基线预览。`selectedBundle` 为 `candidate` 时，`candidateEvidence` 记录已发布的 PNG、测量值和完整文件清单。其他样式和版面调整需经审批。

图像评审默认关闭。请求前先配置[启动器策略](../launcher-core/README.zh.md#host-policy)。宿主在派发前将准备好的请求和附件引用写入会话并等待刷盘。独立的 `map/semantic-qa` 结果记录保存不可信原文，清单仅提供 `semanticCritiqueSha256` 摘要。插件加载期间，同一会话和输出目录的重试共用一次评审和一次候选导出额度。

端到端测试宿主可设置 `GIS_E2E_MAP_CAPTURE=1` 并指定宿主独占的私有 `TMPDIR`。对于声明式版式，记入会话的评审请求会附上已有项目 UUID 对应的固定组件类型及是否支持字号调整。第二次渲染成功后，流程在清理前将两次核验过的 PNG、QPT 和修订记录写入该目录下新建的私有对比目录。留存失败时停止发布。宿主收集证据后删除临时目录树。

<a id="publication-and-recovery"></a>
## 发布与恢复

后端复制输入快照、解码核对 PNG 尺寸并复核源文件身份。PNG 和序列化回执各自满足 `maxOutputBytes`（上限 16 MiB）后才独占发布。`OUTPUT_SIZE`、`MISSING_GLYPH` 和 `LAYOUT` 均不会改动目标文件。可降低分辨率、安装覆盖所需字符的字体（如 Noto Sans CJK SC）或缩短标签。取消或进程故障后，先检查目标文件，再换名重试。

鉴权失败、取消、候选回读失败或版式绑定与冻结基线不一致时，停止发布所有成果。修订目标被拒或候选导出超出预算时，保留已核验的基线。通过回读但指标退化的候选会保留基线。遇到 `OUTPUT_EXISTS` 时改用未占用的目标。最终发布开始前，资源代理带 `phase: admission` 的结构化 `RESOURCE_BUSY` 会原样返回，保留 `denial` 和 `retryable: false`。再次提交前先检查容量。提交或重命名失败、确认丢失和清理结果未知仍会锁定会话的发布操作。重新加载插件前先核查目标及清理状态。

工作进程以退出码 0 报告拒绝时，使用 `error` 携带字段和值均受限的诊断对象，外层可选 `success: false`。宿主用经过校验的错误码、阶段、原因和允许的细节生成提示。对 `map.produce` 的旧格式错误，宿主为 `PIXEL_LIMIT`、`OUTPUT_SIZE`、`MISSING_GLYPH` 和 `LAYOUT` 提供固定提示。其他旧格式或无效诊断返回 `PROCESS_FAILED`。宿主丢弃工作进程的原始消息。`map.produce_cartography` 的沙箱在配置的物理内存额度之外为原生库预留虚拟地址空间。工作进程失败且无有效诊断时，宿主报告 `PROCESS_FAILED`、阶段 `execute` 和原因 `FAILED`。重试前检查运行环境内存和页面分辨率。标题和元数据中避免使用 `data:` 等 URI 前缀。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 地图导出

#### 模型看到什么

`map.produce` 返回文件身份、质检结果和版式元数据。v2 的 `map.thematic` 还列出字体家族、路径、字体索引、覆盖字符数、各级计数、QA 计数及各版块的像素矩形。`map.produce_cartography` 返回制图清单、适用的点击回溯身份和已核验的发布事实。

#### Token 影响

回执长度随标签和路径增长。栅格像元和 PNG 字节保留在文件中。

#### KV 缓存影响

工具调用和回执进入常规会话历史。插件不改变缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅固定版式支持矢量叠加。专题版式拒绝极端宽高比和五磅字号仍无法容纳的文字。调用方提供面积和占比标注。GeoPDF 需要支持创建和回读的 GDAL PDF 驱动。
