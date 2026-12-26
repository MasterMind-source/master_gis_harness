---
description: "附加二维选区、审阅地图附图、拾取 WebGL2 地形坐标，并使用 QGIS Studio 制作带地理配准的图册。"
---

# 数据展示、交互与专业制图

[English](visualization-studio.md) | 中文

将地图或属性表选区附加到对话，审阅渲染地图，或在三维地形网格上拾取坐标。使用 QGIS Mode B 内嵌预览制图与交付 GeoPDF。需要桌面编辑时，可交接至 Mode A。

**阅读导引**

- [前提与整合包](#prerequisites-and-packs)
- [2D 选区联动与附图审阅](#map-selection-and-visual-review)
- [WebGL2 三维地形拾取](#webgl2-3d-terrain-picking)
- [QGIS Mode B 制图与 GeoPDF 图册](#qgis-mode-b-cartography)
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

在内容中心，宿主所有者可以通过 `gisAssetRegistry/inspectPack` 按确切版本或摘要查看单个资产包。只读摘要的 JSON 上限为 2 KiB，最多列出 12 种文件类型。使用**打开资产标签页**执行安装、回滚等现有资产操作。LiveShare 查看者无权访问内容中心或查看资产包详情。

<a id="map-selection-and-visual-review"></a>

## 2D 选区联动与附图审阅

1. 在地图预览中选择要素，或在属性表中选择对应行。`DatasetPane` 支持同一图层内 1–1,000 个去重后的要素 ID（FID）。点击**添加选择到对话**，发送前核对草稿附件名称。
2. 若都江堰选区已过期，移除旧附件，点击**清除并重选**，再选择映秀并附加。发送时，宿主重新核对文件摘要与工作区修订号。核对回复是否准确识别映秀镇，且与当前源记录一致。
3. 统计局部数量时，指明空间子集，例如岷江缓冲带或子流域连接成果。1 千米缓冲带示例筛出 13 个居民点，空间连接保留 312 个有名居民点，未匹配数为 0。对照源数据核验地名、要素类型与数量。派生任务执行前先核对四项审批摘要。[审批基础](operations.zh.md#use-the-workbench-and-review-approvals)

> 请告诉我附件记录的名称和要素类型。

![地图和属性表中选中的川西居民点](../assets/manual/map-feature-selection.png)

**详情分页。** `selectionPolicy.maxDetailFeatures` 限制每页详情的要素数（1–32，默认 8）。`selectionPolicy.maxDetailAttributes` 限制每个要素的属性数（1–24，默认 6）。当要素数超过上限或详情超出快照大小时，附件会包含 `featureCount`、`bbox` 和带 `version`、`offset` 的 `detailReference`。选择**从第…个要素起添加详情**可附加后续页。为容纳数据，每页可能减少要素数，单个要素可能报告 `omittedAttributes`。

**QGIS Studio 选区。** 交互式选区的 `select_features.fids` 最多接受 1,000 个 FID。拾取选区的对话附件在 `selection.fids` 中最多接受 8 个 FID。数据预览的点击回传流程要求列表在提供时必须包含主 FID。

**选区预算。** `selectionTurnBytes` 为 1–32,768 的整数，默认 32,768 个 UTF-8 字节。预算按完整序列化后的选区附件计算，在同一轮对话中累计。超出预算时从尾部移除附件，并报告省略项数量。

会话控制器单份快照的上限为 8,192 B，每个进程最多保留 1,024 份待用回执。提交选区回执的单轮对话可使用 1–4 个不同 nonce，有效期均为 300 秒（300,000 毫秒）。提交时，控制器重新核对会话、已认证主体及快照。无效或过期的回执返回 `session/attachment-invalid`，其中 `reason=SELECTION_INVALID`。

在对话中附上渲染的 PNG，并按预定显示尺寸审阅。对照实际图像核验回复。入门示例指出比例尺或页脚附近缺字，以及入口标注压在橙色洪水边界上。

> 检查预览图中入口名称是否清晰，有无缺字或遮挡。按预定显示尺寸检查标题、图例和配色。

![入门地图附图的审阅结果](../assets/manual/map-vision-review.png)

下曼哈顿地图按相交建筑数为 799 个地块着色。保留 16 个零相交地块，并核对图例涵盖最大值 11。计数衡量相交建筑数量，覆盖率使用裁切后的建筑面积除以地块面积。[地块计算](domain-recipes.zh.md#vector-and-spatial-sql)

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

**图册自动质检。** 为 `map.produce_cartography` 的图册输出设置 `atlasQaPolicy.mode`，可选 `smart`（默认）、`even` 或 `all`。`atlasQaPolicy.maxPages` 为 1–24 的整数，默认 3。该策略用于自动检查 PNG。上述 GeoPDF 步骤用于人工审阅和宿主组装。

- `smart` 最多检查三页。可抽取至少三页时取首、中、尾页，其中中间页的零基索引为 `floor((N-1)/2)`，`N` 为总页数。抽一页取首页，抽两页取首尾页。
- `even` 抽取 `k = min(N, maxPages)` 页，零基索引为 `floor(i*(N-1)/(k-1))`，其中 `i` 从 0 到 `k-1`。`k=1` 时取首页。
- `all` 检查所有页面，忽略 `maxPages`。超过 24 页时以 `ATLAS_QA_PAGE_LIMIT` 拒绝运行。质检 PNG 与 `production.json` 合计超过 128 KiB 时，以 `ATLAS_QA_BUDGET_EXCEEDED` 拒绝运行。

`manifest.visualQa.atlas` 记录 `mode`、`maxPages`、`totalPageCount`、`coverage`（`inspectedPageCount`、`ratio`、`complete`）、`pages` 和 `passed`。首页文件名为 `atlas-preview.png`，其余受检页按实际页号命名，例如 `atlas-qa-003.png`。`passed` 适用于已检查页面。通过 `coverage.complete` 确认是否已检查所有页面。`visualQa.maxRounds` 独立控制质检轮数，范围为 1–3，默认 3。

<a id="stream-the-optional-mode-a-desktop"></a>

## 可选 Mode A 桌面串流

Mode B 提供无界面 PyQGIS 预览与 Processing。使用 Mode A 串流时，准备图层路径相对工作区的 `.qgz` 工程，并配置宿主 QGIS、Xvfb、带 HTML5 资源的 Xpra 与兼容查看器。交接前先探测助手程序，并保存或放弃 Mode B 的待处理编辑。

Mode A 在私有副本上编辑，期间暂停 Mode B 的预览和编辑。保存桌面改动后提交已审阅的副本，也可取消交接并丢弃副本。提交或取消成功后，Mode B 会以新工程修订号重新载入。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)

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
| `OUTPUT_QC_FAILED` | 制图成果未通过独立读回核验。 | 重新生成图册或使用成果前，检查输出文件与清单。 |
| 范围裁剪失败并返回 `BACKEND_ERROR` | `gdal:cliprasterbyextent` 使用 `qgis_process`，且可能需要原生计算进程的 `/usr/bin:/bin` PATH 中存在 `gdal_translate`。 | 运行 `gis-doctor` 或启动器环境体检，比对宿主与计算进程的 PATH 检查结果并补齐命令。 |
| `DIRTY_PROJECT` | Mode B 预览有待处理编辑。 | 保存或放弃这些改动后重新交接。 |
| `MODE_A_UNAVAILABLE` 或 `MODE_A_FAILED` | 缺少 `xpra` 等助手程序通常报告 `MODE_A_UNAVAILABLE`。桌面启动过程中或启动后的故障可报告 `MODE_A_FAILED`。 | 核对 [Mode A 要求](#stream-the-optional-mode-a-desktop)，包括工程格式和路径。若已开始交接，取消并返回 Mode B。 |
| `CAS_CONFLICT` 或 `WRITE_UNKNOWN` | 原工程已变化，或写入结果未知。 | 冲突时取消副本并检查原件。结果未知时停止编辑，核验已保存文件后再打开。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

附图审阅检查目标比例下可见的内容。GIS 文件的几何、CRS 与范围须独立核验。地形拾取描述已登记网格在局部坐标框架中的位置。GeoPDF 导出带独立地理配准的单页文件，由宿主组装所需的多页文件并最终回读。

`qgis_process` 用法见 [QGIS 目录配方](domain-recipes.zh.md#qgis-catalog-recipes)，签名自定义脚本与模型见[创造模式](creation-mode.zh.md#author-and-trial-extensions)。
