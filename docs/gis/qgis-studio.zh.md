---
description: "从数字高程模型提取地形与水文结果，编辑 QGIS 工程，质检中文专题地图并导出地理配准图集。"
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# 地形水文、专题制图与 QGIS Studio

[English](qgis-studio.md) | 中文

<a id="what-problems-it-solves"></a>

## 能解决什么问题

从数字高程模型（DEM）生成坡度、坡向和山体阴影栅格。使用签名的 QGIS Processing 配方分析汇流，包括填洼、D8 流向计算、流域划分和河网提取。

在 PyQGIS Mode B 中打开工程，预览样式改动，并在属性表或地图上选取要素。制作带矢量叠加层、中文标题和图例的专题地图，在一次导出中运行 1 至 3 轮视觉质检。质检会检查 QGIS PAL 引擎已放置标注的重叠情况。按覆盖要素生成图集，每页导出一份带地理配准的 PDF。

**目录**

- [能解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#prepare-data-and-activate-capabilities)
- [直接这样跟 AI（人工智能）说](#ask-the-ai-directly)
- [操作工作台并查看结果](#use-the-workbench-and-check-results)
- [核验成果与科学适用范围](#verify-deliverables-and-scientific-limits)
- [常见报错与快速恢复](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## 准备数据并启用能力

在获准写入的工作区内操作。把文件放在 `data/`、`projects/` 等可见目录，使用工作区相对路径。提前创建新成果的父目录。只打开受信的工程、图层数据源和样式文档。[工作台设置](operations.zh.md)

| 输入 | 准备工作 |
| --- | --- |
| 高程 | 使用自包含的单波段 GeoTIFF。栅格朝北、无旋转且像元为正方形，采用本地米制 EPSG 投影坐标系，高程以米存储。核对 NoData 掩膜并记录实际高程基准，例如 EGM2008 正高或 WGS 84 椭球高。要让 Processing 将基准声明复制到填洼后的 DEM，请在源文件中写入 `VERTICAL_DATUM`。 |
| 工程与图集 | 准备受信的 `.qgz` 或 `.qgs`，并确保可访问本地图层。制作图集时，准备每个要素对应一页的矢量覆盖图层，确保索引图范围包含所有主图范围。导出前，提交 GeoPackage 的编辑，将事务日志写回主文件并关闭文件。[图集输入](../../packages/gis/map-atlas/README.zh.md#usage) |
| 中文地图文字 | 标题、图例标签和页名使用 UTF-8。在渲染环境中安装覆盖所需中日韩字形的字体，例如 Noto Sans CJK SC。固定版式栅格地图叠加矢量图层时，图层须与 DEM 使用同一投影坐标系。[地图输入与字体](../../packages/gis/map-production/README.zh.md#use-this-package) |

使用 `gis-terrain-hydro` 配置运行原生地形与水文工具。通过 `gis-pack-qgis` 启用 Processing 提供方 `ext-qgis-processing`（配置项 `gis-ext-qgis-processing`）。使用 `gis-pack-cartography-pro` 生产地图。使用统一制图工具 `map.produce_cartography` 时，在配置中将 `cartography: true` 加入 `gis-map-production`。[启用整合包](operations.zh.md#activate-domain-tools)

启动桌面 Launcher 或宿主前，将 `GIS_QGIS_PROCESSING_SHA256` 设置为工作进程环境中获准使用的 `qgis_process` 可执行文件的 SHA-256，须恰好为 64 位小写十六进制字符。

每次调用 `gis_ext_qgis_processing.run` 时，从工具参数说明列出的两份目录摘要中选择与配方匹配的一份，填入 `assetSnapshotDigest`。误用另一份目录摘要会导致调用失败并返回 `ASSET_SNAPSHOT_DRIFT`。[Processing 配方输入与回执](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)

| 配方目录 | `assetSnapshotDigest` 使用的摘要 | 示例 |
| --- | --- | --- |
| 9 项内置配方 | 内置目录摘要（`builtinAssetSnapshotDigest`） | 坡度（`gdal:slope`） |
| `lib/qgis/recipes/` 中的 36 项签名分发配方 | 签名分发目录摘要（`extendedAssetSnapshotDigest`） | 坡向（`gdal:aspect`）、山体阴影（`gdal:hillshade`）和流域划分（`hydro:watershed_bundle`） |

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

Mode B 是默认的 PyQGIS 无界面预览，使用独立的 QGIS 配置，在操作系统沙箱外运行。可选的 Mode A 需要宿主安装 QGIS、Xvfb 和带 HTML5 资源的 Xpra（通常由 `xpra` 和 `xpra-html5` 提供），还需要嵌入应用提供查看器。交接 `.qgz` 前，先保存或丢弃 Mode B 中待处理的修改。Mode A 持有写入锁，在私有副本上编辑。提交时会核对原文件摘要，发布工程并重新加载 Mode B。副本上的图层数据修改会被丢弃。[桌面交接与串流](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)

<a id="ask-the-ai-directly"></a>

## 直接这样跟 AI 说

将提示词复制到对话中。把示例路径、图层名、坐标系和垂直基准换成已为研究区核实的值。宿主为该工作区启用工具访问权限后，Studio 可通过 `gis.qgis.handover` 打开获准的工程。

### 提取地形指标并划分流域

> 先核对 `data/dem.tif` 是否朝北、像元是否为正方形、高程是否以米存储，并确认声明的垂直基准为 EGM2008。然后用 QGIS Processing 生成以度为单位的坡度、下坡方向的坡向和山体阴影。用 D8 划分流域，把填洼高程、流向、汇流累积量、流域、河网和可选的出水口点写入新的 `drainage` 目录。报告河网阈值对应的像元数，并标出与 DEM 边界或 NoData 边界相接的流域。

### 打开工程并调整样式

> 在 QGIS Studio Mode B 中打开 `projects/terrain.qgz`。把高程图层的色带改为 Viridis，并显示预览。选择一个河网要素，显示对应的属性行和地图高亮。保存前让我检查改动。如果要继续询问这个要素，我会把地图点选结果添加到对话。

### 质检中文专题地图

> 用 `data/dem.tif` 和 `drainage/streams.gpkg` 的 `streams` 图层制作中文专题地图，标题用「地形与汇流网络」，图例标签也用中文。在同一次导出中最多运行 3 轮视觉质检。报告最后尝试轮次、选用轮次和停止原因，并展示选用的 PNG、空白占比、对比度、边缘裁切和标注重叠情况。

### 导出地理配准图集

> 为 `data/coverage.gpkg` 中 `districts` 图层的每个入选要素生成一页 GeoPDF。使用已核实的投影坐标系，按 `district_id` 排序，显示中文区名，并加入索引图。导出到新的 `runs/terrain-atlas` 目录。回读每份 PDF，检查地理配准，报告页清单和文件摘要。

<a id="use-the-workbench-and-check-results"></a>

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

## 操作工作台并查看结果

在 QGIS 工程预览中交互编辑，再通过导出工具卡片检查渲染成果。

1. 在 QGIS 工程预览中，通过 **QGIS 工程**选择工程，或在按钮出现时选择**打开此工程文件**。Mode B 会自动按有效的已保存范围渲染首帧，或使用图层全范围。如果没有画面，使用**设置地图范围**和**渲染地图**。
2. 在**当前图层**中选定图层，展开**图层样式**，选择**色带**并点击**应用样式**。画布会重新渲染。选择**保存工程**发布工程改动。重新打开时，如果 Studio 提供**恢复草稿**或**丢弃草稿**，请先确认要继续使用哪个状态。[工程恢复](../../packages/gis/qgis-studio/README.zh.md#switch-projects-and-recover-edits)
3. 选择可见的矢量图层，在画布上点击要素，地图会高亮并更新**属性记录**。勾选属性行会同步更新地图高亮。核对已验证的画布点选结果的图层和要素摘要，点击**添加选择到对话**。草稿会携带选取结果的 nonce（一次性标识），预览会显示距 `expiresAt` 的剩余有效时间。请在到期前发送。如果选取过期或因工程变动而失效，请重新点选并添加。[渲染与选取](../../packages/gis/qgis-studio/README.zh.md#rendering-and-selection)

![Mode B 工程预览中的已选河段、对应属性行与添加选择到对话按钮](../assets/manual/manual-qgis-mode-b-studio.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

在 `map.produce_cartography` 卡片中找到**视觉质检**，打开**选用轮次的 PNG**。**最后尝试轮次**（`lastAttemptedRound`）是最后一次尝试渲染的轮次。**选用轮次**（`selectedRound`）是实际发布的轮次。**停止原因**说明质检为何结束。截图中首轮触及左边缘，第 2 轮通过并被选用。

| 卡片字段 | 核对内容 |
| --- | --- |
| **空白占比** | PNG 中背景所占比例。通过上限为 99.5%。 |
| **对比度** | 前景与背景的亮度对比。通过下限为 1.5。 |
| **边缘裁切占比**、**涉及边缘** | 绘图内容触及边缘像素的比例以及涉及的边。边缘接触为零才通过。 |
| **标注重叠率** | 已放置的 PAL 标注中，占用区域发生重叠的比例。重叠率为零才通过。未放置的标注不计入。 |

将 `visualQa.maxRounds` 设为 1 至 3，默认 3。视觉质检检查打印版式 PNG。仅导出图集时，检查首个覆盖页的预览。自动调整仅适用于触及边缘且允许调整的声明式页面，先在每侧增加 1 毫米留白，再尝试增加 2 毫米。达到阈值、指标未改善、用完轮次或没有可用调整时，质检结束。

![视觉质检卡片显示两轮指标、降为零的边缘裁切占比和选用的版式 PNG](../assets/manual/manual-visual-qa-metrics.png)

![Mode B 工程预览与选用的视觉质检结果操作演示](../assets/manual/manual-demo-qgis-visual-qa.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## 核验成果与科学适用范围

打开已发布的文件，用回执确认核验结果对应的确切成果。

| 核验项 | 核对内容 |
| --- | --- |
| Horn 坡度与坡向 | 使用 `terrain.derive` 分别生成坡度和坡向，以获得独立的数值回读检查。确认 GeoTIFF 为 Float32，网格与坐标系匹配源文件，坡度以度计，坡向为从格网北顺时针量取的下坡方向。工具会独立复算 Horn 角度和有效像元掩膜。核对回执中的 NoData 像元数、垂直基准和输出 SHA-256。[Horn 核验](../../packages/gis/terrain-derivatives/README.zh.md#usage) |
| 填洼与汇流 | 对照源文件核对填洼 DEM 的坐标系、朝北的正方形像元网格、高程单位和已声明的 `VERTICAL_DATUM`。Processing 配方保留源网格并复制已有基准声明。D8 流向、汇流累积量和流域标签共用网格，值用于记录汇流或标识流域。检查河网阈值，以及栅格和 NoData 边缘的排水情况。Processing 水文配方最多接受 262,144 个像元。 |
| PNG 与 JSON 回执 | `map.produce` 返回带图像尺寸和 SHA-256 的 PNG 回执。同坐标系矢量叠加可用其固定版式，带样式的多图层版式可用统一制图工具。`map.produce_cartography` 为 `production.json` 返回 JSON 回执，其中列出已发布文件的摘要，包括选用的 PNG。打开地图核对中文文字、标注与图例。 |
| 交付命名 | Processing 和固定叠加地图使用 ASCII GeoPackage 表名，例如 `streams`。固定版式在工作区根目录使用新的 ASCII PNG 文件名，例如 `terrain.png`。统一版式或图集使用 ASCII 逻辑图层 ID，并新建目录名为 ASCII 的 `runs/name`。使用 `gis.delivery.export` 打包受支持的 PNG 与矢量成果时，在根目录使用新的 ZIP 名称，例如 `Terrain-map.zip`。文件名主体以 ASCII 字母开头，随后最多添加 80 个 ASCII 字母、数字、下划线或连字符。显示用的标题和图例保留 UTF-8。 |
| GeoPDF 与输入字节 | 使用 `map.atlas.export` 或 `map.produce_cartography` 的图集功能时，使用已将事务日志写回主文件且无活动 SQLite 附属文件的静态 GeoPackage。规划和导出核验同一份以 SHA-256 固定的输入字节。独立工具在 `atlas.json` 中记录页数、覆盖要素 ID 和文件摘要，统一工具则记录在 `production.json` 中。每个形如 `page-001.geo.pdf` 的页面均须能由 GDAL PDF 驱动回读，并具有指定坐标系及可用的地理变换。导出需要支持创建与回读的驱动。[图集导出核验](../../packages/gis/map-atlas/README.zh.md#atlas-exports) |

确认 DEM 的分辨率与排水范围适合研究目的。地形汇流结果反映输入的高程表面。视觉质检衡量页面可读性。交付前复核科学解释并逐页查看图集。

宿主 Xpra 为 Mode A 桌面串流提供可选支持。宿主的 `gdal_translate` 可执行文件是手动转换栅格的可选工具。地形回读和 GeoPDF 核验使用工作进程中配置的 GDAL 绑定与驱动。[宿主体检](../../scripts/gis-doctor/README.zh.md)

<a id="recover-from-common-errors"></a>

## 常见报错与快速恢复

先查看工具结果或预览提示，再修改输入。重试发布时使用新的目标路径。

| 现象 | 快速恢复 |
| --- | --- |
| Mode A 报 `MISSING_HELPERS` | 宿主缺少 `xpra`、Xvfb 或 QGIS 时，探测返回 `fallbackMode: mode-b`，工作台会自动提供现有的 Mode B 预览。如果仅缺少 HTML5 资源，探测返回 `XPRA_HTML5_UNAVAILABLE`，同样回退。 |
| Processing 不可用或可执行文件摘要校验失败 | 缺少 `GIS_QGIS_PROCESSING_SHA256` 时，Processing 配置项被禁用。摘要格式无效时可能报 `INVALID_QGIS_DIGEST`。摘要与工作进程中的文件字节不匹配时，后端校验失败。更正可执行文件摘要后重启宿主。桌面用户必须完全退出整个 Launcher，再从更新后的环境重新启动。常驻 Core 在启动时继承该摘要，仅重启单个实例无法刷新。 |
| 切换配方后出现 `ASSET_SNAPSHOT_DRIFT` | 重新核对[配方目录](#prepare-data-and-activate-capabilities)，将对应摘要填入 `assetSnapshotDigest`。保持可执行文件摘要不变。 |
| DEM 网格或垂直基准被拒绝 | 如果网格旋转或像元不为正方形，准备采用米制 EPSG 投影坐标系的朝北正方形像元 GeoTIFF。`hydro.flood_scenario` 所需的基准声明缺失或为未知时，返回 `VERTICAL_DATUM_UNRESOLVED`。从源元数据确认基准后再试。Processing 填洼工具允许缺少基准。对本工作流程，请要求 AI 在基准无法核实时停下。 |
| `MISSING_GLYPH` 或中文无法辨认 | 在渲染环境中安装覆盖所需字符的字体。重新渲染后检查标题和图例。 |
| `selectedRound` 早于 `lastAttemptedRound` | 后续轮次退步或与较早轮次持平。`no_improvement` 会保留较早的最佳 PNG。在批准进一步调整之前，先核对该文件和对应指标。 |
| 输入变化导致图集导出被拒绝 | 完成编辑，将事务日志写回主文件并关闭 GeoPackage，再按稳定文件重新规划和导出。快照发生变化会使本次导出失效。如果 PDF 驱动报 `GEOPDF_UNAVAILABLE`，请使用具备 PDF 创建与回读能力的工作进程。 |
