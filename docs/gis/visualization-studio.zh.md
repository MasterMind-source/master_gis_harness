---
description: "附加二维选区、审阅地图附图、拾取 WebGL2 地形坐标，并使用 QGIS Studio 制作带地理配准的图册。"
---

# 数据展示、交互与专业制图

[English](visualization-studio.md) | 中文

将地图或属性表选区附加到对话，审阅渲染地图，或在三维地形网格上拾取坐标。使用 QGIS Mode B 内嵌预览制图与交付 GeoPDF。需要桌面编辑时，可交接至 Mode A。

**阅读导引**

- [前提与整合包](#prerequisites-and-packs)
- [数据预览与图层对比](#data-preview-and-layer-comparison)
- [2D 选区联动与附图审阅](#map-selection-and-visual-review)
- [WebGL2 三维地形拾取](#webgl2-3d-terrain-picking)
- [QGIS Mode B 制图与 GeoPDF 图册](#qgis-mode-b-cartography)
- [用 GeoJSON 和 CSV 绘制全球分级设色图](#world-choropleth)
- [自动视觉质检与可选模型审阅](#cartography-visual-qa)
- [可选 Mode A 桌面串流](#stream-the-optional-mode-a-desktop)
- [故障排查](#recover-from-common-errors)
- [运行边界与进阶导读](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## 前提与整合包

使用已授权的可写工作区，渲染前登记输入与输出目录。Mode B 可打开本地图层可读的可信 `.qgs` 或 `.qgz` 工程。交接至 Mode A 须使用 `.qgz` 工程，图层路径须相对工作区。为渲染环境安装所需字体，例如 Noto Sans CJK SC。[工作台前提](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包与输入 |
| --- | --- |
| 地图与属性表选区 | 启用矢量预览的 `gis-pack-foundation.dspack`。将都江堰经映秀至汶川沿线的 OpenStreetMap 居民点准备为 `EPSG:32648` 的 GeoPackage。 |
| 地块制图 | `gis-pack-scenario-parcel-map.dspack` 引用矢量数据与专业制图整合包。使用支持中文字形的 PyQGIS/GDAL 渲染环境。入门地图使用 `EPSG:32654` 入口点、洪水面与 DEM。下曼哈顿计数图使用裁切到研究区的 `EPSG:26918` NYC Open Data 地块与建筑轮廓。 |
| 地形预览 | `gis-pack-3d-pointcloud.dspack`、用于点云准备的兼容 PDAL、米制投影 DSM 格网及 WebGL2 浏览器。纽约示例使用 USGS 3DEP LAZ 与未压缩 LAS 1.2 点格式 1 子集。 |
| 岷江流域图册 | `gis-pack-scenario-watershed-map.dspack` 引用地形水文与专业制图整合包。QGIS 后台需加装 `gis-pack-qgis.dspack`。准备裁切至 `EPSG:32648` 的 Copernicus GLO-30 DEM，确认北向上、方形米制像元、已声明的 NoData 与 EGM2008 基准，并准备对齐的 OSM 干流、城镇、子流域、制图轻量 DEM 与 2 个带页名的图册分幅。 |

在[内容中心](creation-mode.zh.md#gis-content-center)，宿主所有者可以通过 `gisAssetRegistry/inspectPack` 按确切版本或摘要查看单个资产包。只读摘要的 JSON 上限为 2 KiB，最多列出 12 种文件类型。使用**打开资产标签页**执行安装、回滚等现有资产操作。LiveShare 查看者无权访问内容中心或查看资产包详情。

内容中心跟随工作台的浅色或深色主题。侧栏较窄时，类别控件排成两列，元数据值换行显示在标签下方。

<a id="data-preview-and-layer-comparison"></a>

## 数据预览与图层对比

在 Web 工作台或桌面启动器打开的工作台中，预览工作区文件或 GIS 工具的成果。点击**浏览工作区**选取兼容文件，或输入相对工作区的路径，再点击**加载图层**。比较前，核对主图层、叠加图层的坐标参考系（CRS）及单位。

- **矢量。** 卷帘模式下，MapView 只命中各图层在分隔线相应一侧绘出的要素。并排模式有两个画布，分别按各自可见的图层拾取。预览通过 GDAL OSR 读取投影线性单位及其与米的换算系数。经纬度坐标以度显示。无法可靠确认 CRS 或单位时，只可单独查看该图层。可对齐的叠加图层会转换至主图层 CRS。
- **栅格。** 对比时将叠加栅格对齐到主预览的范围及像元格网。出现 `no-overlap` 时，叠加层在当前窗口没有覆盖。出现 `all-nodata` 时，两者覆盖相交，但对齐后的样本没有有效像元。检查对比窗口及源掩膜后再解读结果。
- **直方图与采样。** 每个预览波段提供 32 箱直方图、数值范围与有效采样像元数。在 RGB 预览中，使用波段选择器查看各颜色通道的统计。查看采样比例与要素和顶点绘制预算提示。全图层统计应另行计算。
- **交互与辅助显示。** MapView 使用 `requestAnimationFrame` 合并绘制。在视图和图层相同的卷帘位置变更期间，它复用离屏图层缓存。工作台的 `forced-colors` 支持覆盖地图控件、状态与直方图，并采用系统配色。

### 外观与工作台密度

在**设置 → 常规**中选择**主题预设**。经典制图（Cartographic Classic）、暖色测绘（Warm Survey）和高对比野外（High-Contrast Field）三套配色，在浅色及深色模式下的工作台文字与背景均达到 WCAG AA 对比度要求。通过**工作台密度**选择紧凑（`compact`）、默认（`default`）或宽松（`comfortable`），独立调整间距与文字大小。

<a id="map-selection-and-visual-review"></a>

## 2D 选区联动与附图审阅

1. 在地图或属性表选择同一图层内 1–1,000 个不同的要素 ID（FID）。点击**添加选择到对话**，将选区附加到当前草稿。
2. 选择一个建议问题可将选区与可编辑文本一起插入输入框。建议文本只写入未改动的空白草稿，也可复用草稿里同一个仍有效的选区附件。`AttachSelection` 保留已有文本和其他附件，附件的宿主签发 `nonce` 只能由签发所在会话提交。核对、编辑并手动发送。
3. 附件过期时移除旧附件，再清除并重新选择。发送时宿主会重新检查会话、身份和选区快照。按当前源记录核对回复中的地名、要素类型或数量。派生任务执行前先核对四项摘要。[审批基础](operations.zh.md#use-the-workbench-and-review-approvals)

> 请告诉我附件记录的名称和要素类型。

![地图和属性表中选中的川西居民点](../assets/manual/map-feature-selection.png)

**详情分页。** `selectionPolicy.maxDetailFeatures` 限制每页详情的要素数（1–32，默认 8）。`selectionPolicy.maxDetailAttributes` 限制每个要素的属性数（1–24，默认 6）。当要素数超过上限或详情超出快照大小时，附件会包含 `featureCount`、`bbox` 和带 `version`、`offset` 的 `detailReference`。选择**从第…个要素起添加详情**可附加后续页。为容纳数据，每页可能减少要素数，单个要素可能报告 `omittedAttributes`。

**QGIS Studio 选区。** 交互式选区的 `select_features.fids` 最多接受 1,000 个 FID。拾取选区的对话附件在 `selection.fids` 中最多接受 8 个 FID。数据预览的点击回传流程要求列表在提供时必须包含主 FID。

**选区预算。** `selectionTurnBytes` 为 1–32,768 的整数，默认 32,768 个 UTF-8 字节。预算按完整序列化后的选区附件计算，在同一轮对话中累计。超出预算时从尾部移除附件，并报告省略项数量。

会话控制器单份快照的上限为 8,192 B，每个进程最多保留 1,024 份待用回执。提交选区回执的单轮对话可使用 1–4 个不同 nonce，有效期均为 300 秒（300,000 毫秒）。提交时，控制器重新核对会话、已认证主体及快照。无效或过期的回执返回 `session/attachment-invalid`，其中 `reason=SELECTION_INVALID`。

在对话中附上渲染的 PNG，并按预定显示尺寸核对标题、图例、比例尺和标注。结合实际图像核验回复。

> 检查预览图中入口名称是否清晰，有无缺字或遮挡。按预定显示尺寸检查标题、图例和配色。

![入门地图附图的审阅结果](../assets/manual/map-vision-review.png)

按相交建筑数为地块着色时，保留零相交地块，并核对图例涵盖成果的最大计数。覆盖率使用裁切后的建筑面积除以地块面积。[地块计算](domain-recipes.zh.md#vector-and-spatial-sql)

![按相交建筑数量着色的下曼哈顿地块](../assets/showcase/parcel-map.png)

<a id="webgl2-3d-terrain-picking"></a>

## WebGL2 三维地形拾取

1. 准备已登记的米制投影 DSM，记录校验值、CRS、高程单位与垂直基准。纽约示例使用 `EPSG:26918`，东 583,720–584,200 米、北 4,507,520–4,507,920 米，4 米格网与 6 米搜索半径。[点云准备](domain-recipes.zh.md#pointclouds-and-photogrammetry)
2. 将 DSM 转为 GLB 并批准确切的 GLB 摘要。对照回执核对 GLB 与查看器摘要、DSM 校验值与 CRS、网格三角面数、框架、原点与单位。[查看器配置](../../packages/gis/3d-web/README.zh.md)
3. 在 WebGL2 中旋转或缩放，再点击地表。拾取返回格网三角面的交点及米制局部 X/Y/Z，保留 3 位小数。在倒计时结束前点击**添加选择到对话**并发送。取消时清除选点并移除草稿中的附件。过期后重新拾取再发送。

> 将已登记的 DSM 制作为浏览器地形网格预览，并报告局部坐标框架与单位。

**预期结果。** WebGL2 预览返回格网地表的局部坐标。原始 LAZ 回波及其高程应通过点云检查单独核验。CRS、高程单位或垂直基准无法核实时标为未知。

![WebGL2 地形网格预览及局部坐标选点](../assets/manual/terrain-viewer.png)

<a id="qgis-mode-b-cartography"></a>

## QGIS Mode B 制图与 GeoPDF 图册

### 内嵌预览与初稿渲染

内嵌 QGIS 面板跟随工作台的当前主题，已保存和未保存状态的徽标也使用该主题配色。

1. 在 Mode B 内嵌预览打开岷江工程，启用多图层版式与图册工具，横版范围设为轻量 DEM 全幅。
2. 在高程层上叠加子流域、岷江干流与城镇。设置标题「岷江走廊」并添加图例和比例尺。
3. 渲染 PNG 并目视检查，再提出修改要求。

> 用准备好的地形、子流域、干流和城镇图层绘制横版「岷江走廊」。添加图例和比例尺，保存为 PNG。

**预期结果。** 初稿完整覆盖地形范围，包含指定图层与整饰要素。

![岷江工程预览、地形图层和地理配准成果](../assets/showcase/watershed-map-review.webp)

### 附图审阅与图册导出

1. 附上初稿 PNG。隐藏不透明子流域填色，按城镇、干流、高程从上到下排序。
2. 附上修改稿。标题改为「四川岷江走廊地形与水系图」，图例单放右侧，「汶川、映秀、都江堰」单行排在图例下方并避开主图。
3. 附上定稿 PNG 并检查缺字与遮挡。配置汶川和都江堰分幅，索引图范围为东 325,000–425,000 米、北 3,370,000–3,530,000 米。
4. 每个分幅单独导出一个 GeoPDF。核对结果卡中的工程、图层名、几何类型、CRS、单位与输出路径。用独立 GIS 工具重开栅格、矢量和两张单页，核验几何、页名、主图与索引图、CRS 及地理配准范围。需要双页 GeoPDF 时，由宿主用已核验的单页组装，再逐页复核。[图册导出](../../packages/gis/map-atlas/README.zh.md#usage)

> 检查附图有无标签重叠或中文缺字。使用已设置的索引图范围，为每个分幅单独导出一份 GeoPDF。

**预期结果。** 三轮附图审阅覆盖初稿、修改稿与定稿，汶川和都江堰各有一份独立核验的单页 GeoPDF。

![修改后的岷江地图及两张 GeoPDF 的链接](../assets/manual/watershed-map-review.png)

<a id="world-choropleth"></a>

### 用 GeoJSON 和 CSV 绘制全球分级设色图

1. 用 `dataset.schema_validate` 校验边界 GeoJSON。对于单图层文件，可省略 `layer` 或填写不含扩展名的文件名。用 `keepFields` 按确切名称保留所需字段，包括空间关联键。工具先选字段，再检查整合包配置的 64 字段上限，源字段最多 512 个。仅含二维 Polygon 和 MultiPolygon 要素的图层可按 MultiPolygon 读取。
2. 用 `dataset.attributes.clean` 关联指标 CSV。通过 `columnAliases` 在校验 63 字符名称上限前缩短表头。各列名称忽略大小写后须唯一。设 `joinMode: "left"` 可保留未匹配的面要素，包括多次出现且未匹配到的 `-99` 等键值。将来自 CSV 的目标字段设为可空，以便为这些面要素写入 NULL。关联会拒绝规范化后重复的非空 CSV 键。省略 `joinMode` 时执行严格的一对一匹配。数值转换前用 `map_null` 将空白或 `NA` 等标记转为空值。在 `matchRate` 中核对未匹配面要素、匹配但缺值的要素，以及未使用的 CSV 行数。[数据读入与关联选项](../../packages/gis/schema-clean/README.zh.md#use-this-package)
3. 将清洗后的矢量图层传给 `map.produce_cartography`。设 `styles[].kind` 为 `graduated`，将 `field` 设为数值指标字段。省略 `values` 可直接按图层字段分级。选择 `quantile`、`equal` 或 `manual`，指定 `k`，为每级提供一个符号，选用 `manual` 时再提供 `breaks`。用 `noDataLabel` 或 `noDataColor` 自定义 NULL 图例项。
4. 对于全球 `EPSG:4326` 数据，将主图框设为 `EPSG:8857`（WGS 84 / Equal Earth Greenwich）。设置以米为单位的范围，例如 `[-17500000, -8600000, 17500000, 8600000]`，在版式中添加 `scaleBar` 以显示千米比例尺，并为完整图例预留空间。检查 `layout.png` 和 `production.json` 中 `classifications` 的分级界限及计数。[制图选项](../../packages/gis/map-production/README.zh.md#use-this-package)

<a id="cartography-visual-qa"></a>

### 自动视觉质检与可选模型审阅

**确定性质检。** `map.produce_cartography` 最多执行三轮质检（`visualQa.maxRounds`，默认 3）。它测量标注重叠，统计已放置和未放置的标注，检查必需的图例和比例尺是否有效、有无裁切，并核验地图范围有效且未被裁切。图册按要素 ID 和顺序对齐每一页，逐页比较地图范围、标注保留情况、图例和比例尺的完整性。任一页退步都会拒绝该修订。查看整体通过状态时，也应查看表现最差页面的指标。

**图册预览文件。** `atlasQaPolicy.mode` 决定保留哪些 PNG。`smart`（默认）最多保留首、中、尾页，`even` 均匀抽样。两者均受 `maxPages` 限制（1–24，默认 3）。`all` 保留全部 PNG，超过 24 页或质检 PNG 与 `production.json` 合计超过 128 KiB 时拒绝运行。`manifest.visualQa.atlas` 中的 `passed` 覆盖全部页面，`coverage.complete` 表示是否每页都有已保存的 PNG。

**主动启用语义审阅。** 默认禁止地图图像外发。若要使用视觉语言模型（VLM）审阅，请在启动器策略中将 `semanticQa.allowImageEgress` 设为 `true`，将确切的视觉模型列入 `visionModels`，显式设置支持图像输入的费率，并在请求中启用 `semanticQa.enabled`。宿主限制耗时、图像大小、输出 token 和费用。模型以只读方式审阅 PNG（`tools: []`），并将地图文字视为不可信数据。会话审计在发送前记录请求和 PNG 引用，之后记录审阅意见。[启动器策略](../../packages/gis/launcher-core/README.zh.md#host-policy)

**单页修订与发布。** 同一会话和输出目录在多次尝试中合计只允许一次审阅，最多渲染一个候选版本。图册仅支持只读审阅。单页修订须按规定格式提交，改动绑定到基准修订号与版面项 ID，仅允许调整每项的位置、尺寸和字号，幅度分别限于 ±20 mm、±10 mm 和 ±4 pt。宿主在新沙箱渲染候选版本后独立读回核验，仅在所检查的质量指标都未退步时选用候选版本，再原子发布一套含清单和回执的完整成果。可在清单中查看 `selectedBundle`。

**故障处理。** 图像外发未获授权、模型无法处理图像、提供方离线、超时、超预算或回复不符合规定格式时，保留通过读回核验的确定性成果，并记录 `semanticQaSkippedReason`。用户取消、身份验证失败或成果读回失败时停止发布。发布结果未知时，先停止并核对目标位置，再决定是否重试。

<a id="stream-the-optional-mode-a-desktop"></a>

## 可选 Mode A 桌面串流

Mode B 提供无界面 PyQGIS 预览与 Processing。CLI、API 和 MCP 仍是正式支持的主要使用方式。使用 Mode A 时，在 Linux 上准备图层路径相对工作区的 `.qgz` 工程，并配置 QGIS、Xvfb、带 HTML5 资源的 Xpra 和 Bubblewrap。交接前保存或放弃 Mode B 的待处理编辑。

若当前宿主缺少 `xpra` 或其 HTML5 客户端，桌面串流不可用。在已配置的 QGIS 宿主上，可继续用 Mode B 预览和运行 Processing。

桌面启动器将 QGIS 的 `trustedRoots` 绑定到当前实例工作区的规范路径。资产登记使用工作区的同级 `assets` 目录。请在当前实例工作区内进行交接。

Mode A 在内核强制实施的 `L1_BWRAP` 隔离环境中打开工程的私有副本，使用独立的挂载、PID、IPC 和网络命名空间以及私有显示环境。交接期间暂停 Mode B 的预览和编辑。隔离无法启动时返回 `ISOLATION_UNAVAILABLE`，绝不回退到宿主执行。Web 查看器只接收单向 `QGF1` PNG 帧，支持只读查看，不转发键盘或指针输入。

**计算机操作（测试版）**须主动启用。交接后，在 Web 工作台通过**桌面助手**打开**浮动助手面板（测试版）**并获取独占租约，同一时间只有一个控制端可持有。审批或拒绝点击、文字输入或快捷键操作前，先查看待执行动作和脱敏目标。每次审批只能使用一次，并绑定当前帧、目标和租约。脱敏审计时间线记录动作和结果，不保存截图或输入文字。LiveShare 查看者始终无权访问 Mode A 查看器和计算机操作控件。

点击**紧急停止**可原子撤销租约和审批，并阻止待提交的工程写入。宿主会断开串流、停止隔离桌面，并隔离结果不明的操作。恢复前先核验未确认的关停或写入。正常结束时，先保存已审批的桌面改动，再提交已审阅的副本，也可取消交接并丢弃副本。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)

官方提供的**隔离浏览器桥接（测试版）**供宿主集成使用，在 Linux 上启动全新的 Chromium 实例。它在 `L1_BWRAP` 中使用独立配置，保留 Chromium 沙箱，且绝不连接宿主的 Chrome DevTools Protocol（CDP）端点。查看截图后逐项审批操作，包括导航。默认的 `offline-local` 模式只提供明确传入的本地页面。显式授权 `authorized-network` 后，宿主仅从允许列表中的来源和经核验的公网 IPv4 地址获取文档，重定向也须复核。Chromium 始终使用私有网络命名空间。隔离不可用时以 `ISOLATED_BROWSER_UNAVAILABLE` 拒绝启动。

QGIS Studio 负责工程预览与桌面串流。独立的 `qgis-desktop-mcp` 连接器在会话中挂载后，显示在内容中心的 **MCP 连接器**中。宿主所有者可通过 `setConnectorState` 重新连接或断开它。手动和自动重连均会停止接收新请求，等待待处理操作结束，并在确认旧传输关闭后建立新连接。等待超时或无法确认旧传输已关闭时，重连会停止。

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 地图、属性表或地表选区过期 | 草稿引用旧选区，或地表选点倒计时在发送前结束。 | 移除旧附件，清除选区并重新拾取，在有效期内发送。 |
| `SELECTION_INVALID` | 回执过期、未通过核验或超出会话控制器上限。 | 刷新预览，在限制内重新附加选区，并在有效期内发送。 |
| 选区返回 `STALE` 或 `INVALID_GEOMETRY` | 预览或详情引用已过期，或请求的几何或 ID 无效。 | 刷新预览，从同一图层选择有效且不重复的要素后重新附加。 |
| `data-preview` 返回 `QUEUE_LIMIT`、`CANCELLED` 或 `STALE` | 缩略图与数据集请求共享 4 个执行位和 64 个等待位。请求也可能被取消或失效。 | 队列已满时等待空位。刷新失效数据，仍需使用时重试已取消的请求。 |
| 地形查看器无法打开或授权 | 浏览器不支持 WebGL2，或 GLB 摘要未获批。 | 换用 WebGL2 浏览器，并对照回执核对已批准的 GLB 与查看器摘要。 |
| 初稿地形被遮挡 | 子流域填色不透明。 | 隐藏填色，将城镇与干流置于 DEM 上方并重新渲染。 |
| 中文缺字或标注重叠 | 字体覆盖不足或版面拥挤。 | 在渲染环境安装中文字体，调整标注或版式后重审 PNG。 |
| GeoPDF 回读地理配准不一致 | 页面 CRS、主图或索引图范围、宿主组装结果与已审版式不一致。 | 核对两处地图项，独立重开每张单页 GeoPDF，再重新组装并核验合并文件。 |
| `INVALID_ATLAS_QA_POLICY` | 图册抽检策略含不支持的字段或值。 | 核对策略模式和 `maxPages` 的整数范围。 |
| `ATLAS_QA_PAGE_LIMIT` 或 `ATLAS_QA_BUDGET_EXCEEDED` | 全页质检超出页数上限，或 PNG 与清单合计超出字节预算。 | 减少页数或预览大小。允许部分覆盖时可改用抽检模式。 |
| 最终制图发布在准入时返回 `RESOURCE_BUSY` | 资源代理在最终发布开始前拒绝了请求。 | 检查容量报告和活动租约再决定是否重试。若发布或清理结果未知，继续暂停发布，先核查目标和清理状态。[发布与恢复](../../packages/gis/map-production/README.zh.md#publication-and-recovery) |
| `OUTPUT_QC_FAILED` | 制图成果未通过独立读回核验。 | 重新生成图册或使用成果前，检查输出文件与清单。 |
| 范围裁剪失败并返回 `BACKEND_ERROR` | `gdal:cliprasterbyextent` 使用 `qgis_process`，且可能需要原生计算进程的 `/usr/bin:/bin` PATH 中存在 `gdal_translate`。 | 运行 `gis-doctor` 或在**设置 → 环境诊断**中重新检查，比对宿主与计算进程的 PATH 检查结果并补齐命令。 |
| `DIRTY_PROJECT` | Mode B 预览有待处理编辑。 | 保存或放弃这些改动后重新交接。 |
| `UNTRUSTED_WORKSPACE` | 会话工作区未通过实例的信任检查。 | 从当前实例的可信工作区重新打开会话。 |
| `CLOSED` / `NO_QGIS_PROJECT` | 会话未打开 QGIS 工程。 | 任务需要工程时，在 Mode B 打开获准的 `.qgz` 或 `.qgs`。独立数据集可用文件或格式工具处理。 |
| `QGIS_VIEWER_UNAVAILABLE` / `MODE_A_UNAVAILABLE` | 可选的桌面查看器无法启动。 | 取消尚未完成的交接，使用 Mode B 及无界面 PyQGIS 打开获准工程。如需 Mode A，检查 Xpra 和 HTML5 客户端后重新运行 Doctor。 |
| `ISOLATION_UNAVAILABLE` 或 `MODE_A_FAILED` | Linux 隔离无法启动，或隔离桌面故障。 | 核对 [Mode A 要求](#stream-the-optional-mode-a-desktop)，包括 Bubblewrap 和用户命名空间。若已开始交接，取消并返回 Mode B。 |
| `CAS_CONFLICT` 或 `WRITE_UNKNOWN` | 原工程已变化，或写入结果未知。 | 冲突时取消副本并检查原件。结果未知时停止编辑，核验已保存文件后再打开。 |

预览返回 `RESOURCE_BUSY` 时，检查活动租约。界面提示运行时或引擎不可用时，请操作员检查沙箱和服务日志。遇到 `CLEANUP_FAILED` 或 `OUTCOME_UNKNOWN`，等待操作员核实清理及租约状态。在 QGIS Studio 中，先修正无效参数再提交。遇到工程租约过期或运行故障时，先检查当前工程和环境。

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

附图审阅检查目标比例下可见的内容。GIS 文件的几何、CRS 与范围须独立核验。地形拾取描述已登记网格在局部坐标框架中的位置。GeoPDF 导出带独立地理配准的单页文件，由宿主组装所需的多页文件并最终回读。

`qgis_process` 用法见 [QGIS 目录配方](domain-recipes.zh.md#qgis-catalog-recipes)，签名自定义脚本与模型见[创造模式](creation-mode.zh.md#author-and-trial-extensions)。
