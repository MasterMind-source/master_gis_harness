---
description: "预览 QGIS 工程，提取地形图层，调整中文流域地图，并核验带地理坐标的图册。"
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# 地形水文、专题制图与 QGIS Studio

[English](qgis-studio.md) | 中文

<a id="what-problems-it-solves"></a>

打开 QGIS 工程检查图层对齐，生成地形和汇流成果，并导出可独立打开、保留地理坐标的中文图册。

**目录**

- [前提条件与安装包](#prepare-data-and-activate-capabilities)
- [地形派生与水文流域分析](#ask-the-ai-directly)
- [地图版式与图册导出](#produce-and-check-maps)
- [QGIS 后台处理与自定义脚本](#run-qgis-processing-recipes)
- [成果核验](#use-the-workbench-and-check-results)
- [故障排查](#recover-from-common-errors)
- [已知限制](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提条件与安装包

使用可写的工作区和可信的 `.qgs` 或 `.qgz` 工程，确保本地图层可读。在渲染环境中安装包含所需中文字形的字体，例如 Noto Sans CJK SC。[工作台配置与选包](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包文件 | 数据与环境 |
| --- | --- | --- |
| 岷江地形、水文和流域制图 | `gis-pack-scenario-watershed-map.dspack` 引用 `gis-pack-terrain-hydro.dspack` 和 `gis-pack-cartography-pro.dspack`。使用 QGIS 后台时加装 `gis-pack-qgis.dspack`。 | 将 Copernicus GLO-30 高程裁切到川西都江堰经映秀至汶川的岷江走廊，采用 `EPSG:32648`。使用北向上、方形像元、以米计的格网，声明 NoData 值并记录 EGM2008 高程基准。准备已对齐的 OpenStreetMap 干流和城镇、子流域边界、制图用轻量高程栅格，以及两个带页名的图册分幅要素。 |
| 下曼哈顿地块处理 | 后台处理使用 `gis-pack-qgis.dspack`。制作地块地图时加装 `gis-pack-scenario-parcel-map.dspack`。 | 准备 `EPSG:26918` 的 NYC Open Data 地块 GeoPackage。制作地块建筑计数图还需同一区域的建筑轮廓。 |
| 已审核的自定义 QGIS 作业 | `gis-pack-qgis.dspack` 和单独授权的 `gis-pack-geoai-dev.dspack` | 使用已准备的岷江子流域图层及经过审核并签名的指定版本 QGIS Processing 脚本和模型。为扩展试跑配置隔离运行环境。 |

<a id="ask-the-ai-directly"></a>

## 地形派生与水文流域分析

1. 打开岷江工程，检查裁剪后的数字高程模型（DEM）、干流和居民点是否对齐。解读汇流成果前核对高程单位、垂直基准、NoData 掩膜、出水口位置和栅格范围。
2. 从裁剪后的 DEM 计算坡度、坡向和山体阴影。分别保存栅格并保留原件。
3. 分析流域时，使用投影后的 DEM 计算汇流路径并划分流域。制图前对照河道与地形检查流域和出水口位置。[水文配方与输入限制](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)

> 用裁剪后的岷江 DEM 计算坡度、坡向和山体阴影。分别保存三个成果。

**预期结果。** 三份派生栅格均可独立打开，并与源 DEM 对齐。单独按 735 米水位估算淹没范围时，初筛结果包含 14,390 个淹没像元，范围延伸到 DEM 边缘。[结果解读限制](#verify-deliverables-and-scientific-limits)

### 计算地形通视范围（视域）

1. 准备以米为单位的投影 DEM（明确声明 CRS 和 NoData），并选用 `gis-pack-terrain-hydro.dspack`。
2. 指定与 DEM 同坐标系的观察点坐标、地面以上观察高度和显式最大分析距离（`max_distance_m`）。
3. 用 GDAL 或 QGIS 重新打开输出的 GeoTIFF，核对尺寸、CRS 以及可见与不可见像元数。

> 请用 `data/dem-utm48n.tif` 做一张都江堰附近的通视范围图。观察点东 367700 米、北 3430040 米，观察高度 2 米，最远分析 5000 米，保存为 `sichuan-viewshed.tif` 并报告像元统计。

**预期结果。** 都江堰 5,000 米视域生成 335 × 335 的 `EPSG:32648` 栅格，可见像元 6,779、不可见 105,446、无数据 0，与独立 GDAL 复算逐像元一致。当前固定 GDAL 后端采用关闭地球曲率和零折射系数的直线通视模型。

![都江堰 5,000 米通视像元统计与模型边界说明](../assets/manual/sichuan-viewshed.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

## 地图版式与图册导出

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

### 预览工程并渲染初稿

1. 在模式 B 中打开岷江工程，列出当前图层。启用多图层印刷版式和图册功能。横版主图使用轻量高程栅格的完整范围，按文件名识别矢量图层。
2. 在高程底图上叠加子流域、岷江干流和三个城镇。将中文标题设为「岷江走廊」，添加图例和比例尺。
3. 保存渲染后的 PNG，打开图片后再提出修改要求。

> 用准备好的地形、子流域、干流和城镇图层绘制横版「岷江走廊」。添加图例和比例尺，保存为 PNG。

**预期结果。** 保存的初稿覆盖完整地形范围，并显示指定图层和地图整饰要素。

![岷江工程预览、地形图层和地理配准成果](../assets/showcase/watershed-map-review.webp)

### 审阅 PNG 并导出图册

1. 附上初稿 PNG，检查主图和图例。子流域填色遮住地形时，隐藏填色，将可见图层按城镇、干流、高程从上到下排列。沿用版式和分辨率，另存修改后的 PNG。
2. 附上修改稿，对照初稿检查地形、河道和城镇是否清晰。将标题改为「四川岷江走廊地形与水系图」，图例单独放在右侧，将「汶川、映秀、都江堰」排成一行放在图例下方，避开主图。沿用版式、图层顺序和分辨率，另存 PNG。
3. 附上定稿 PNG。检查标题、图例和地名的位置，有无遮挡或缺字。放大页名，使用已准备的两块分幅及其中文名称制作汶川和都江堰两页。保留主图和索引图，以及城镇、干流和高程图层。索引图范围设为东向 325,000–425,000 米、北向 3,370,000–3,530,000 米，覆盖两页主图范围。
4. 导出为 GeoPDF，保留两份单页文件。逐页独立打开，检查中文页名、主图与索引图、CRS 和图幅范围。[图册输入与导出](../../packages/gis/map-atlas/README.zh.md#usage)

> 检查附图有无标签重叠或中文缺字。使用已设置的索引图范围，为每个分幅单独导出一份 GeoPDF。

**预期结果。** 对初稿、修改稿和定稿各进行一次附图审阅。图册导出汶川和都江堰两份带地理坐标的单页文件。

![修改后的岷江地图及两张 GeoPDF 的链接](../assets/manual/watershed-map-review.png)

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## QGIS 后台处理与自定义脚本

### 运行目录中的配方

1. 请管理员配置 PyQGIS/GDAL，核验已批准的 `qgis_process` 可执行文件与配方目录。从已配置目录选择配方，确保摘要与审批一致。[后台处理配置](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)
2. 启用 QGIS 后台处理，选择准备好的地块图层和新的输出路径。运行质心配方。另需地块凸包时，单独运行凸包配方并指定另一条输出路径。

> 用 QGIS 计算纽约地块质心，将点图层另存为 GeoPackage。报告输出路径。

**预期结果。** 使用准备好的地块数据时，质心图层包含 799 个点，单独生成的凸包图层包含 799 个要素。

下图表示各地块相交的建筑数量。请打开后台处理成果核验质心点图层。[地块地图核验](vector-analytics.zh.md#use-the-workbench-and-check-results)

![按相交建筑数着色的下曼哈顿地块地图](../assets/showcase/parcel-map.png)

### 运行已审核的脚本和模型

1. 在已配置的离线 OCI 环境中固定已批准且启用的签名脚本和模型版本。允许工作流执行前，核对步骤、输入与参数、固定资产版本和资源预算四项摘要。快照或运行范围与预期不符时，拒绝执行。[工作流审批](operations.zh.md#use-the-workbench-and-review-approvals)
2. 分别运行 100 米缓冲脚本和中心点模型。两者均使用原始子流域图层，并各指定一个新的 GeoPackage。
3. 重新打开两份 GeoPackage，检查几何类型、有效性和要素数。

> 对原始岷江子流域运行已批准的 100 米缓冲脚本与中心点模型。分别保存成果并报告要素数。

**预期结果。** 脚本生成 64 个有效缓冲面。模型生成 64 个点。

![已批准的 QGIS 脚本和模型生成的岷江子流域成果](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

## 成果核验

1. 在预览卡和后台处理卡核对工程、图层名、几何类型、CRS、单位及输出路径。查询要素前，在地图选中要素或在属性表选中对应行，并附上选区。
2. 用独立 GIS 读取工具打开保存的栅格、矢量与 GeoPDF 图页。对照原始数据和已审阅的设置核对元数据及范围。如需助手导出且经过独立核验的文件，使用独立图页。
3. 如需合并成双页 GeoPDF，请宿主操作者组装两份独立图页，并在合并文件中逐页核验。

**预期结果。** GIS 读取工具可打开保存的文件，几何、CRS 和范围符合预期，两张 GeoPDF 图页均保留地理坐标。

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 初稿中地形被遮挡 | 子流域填色不透明。 | 隐藏填色，将城镇和干流置于高程底图上方，重新渲染 PNG 并审阅。 |
| 中文标注缺字或遮挡主图 | 渲染字体缺少所需字形，或标注与地图要素重叠。 | 在渲染环境中安装包含所需字形的字体，调整版面并检查新 PNG。 |
| 按范围裁剪失败 / `BACKEND_ERROR` | 基于 GDAL 的裁剪（`gdal:cliprasterbyextent`）需要 `qgis_process`，以及在原生 worker 的 `/usr/bin:/bin` 路径中可见的可选 `gdal_translate` 命令（仅存在于交互式宿主 shell PATH 不够）。缺少所需工具时没有可核验成果。 | 运行 `gis-doctor` 或启动器环境体检对比宿主与 worker PATH，补齐所需命令后重试。 |
| `EXTENSION_NOT_ACTIVE` | 所选扩展已停用，执行被阻止。 | 核实所选快照的状态和原因。使用已启用且已审核的快照。[扩展审核](operations.zh.md#approve-and-activate-extensions) |
| `EXTENSION_REVOKED` | 签名快照已撤销，重试不会写入新文件。 | 确认撤销状态，停止使用该快照。审核可用的替代版本后再运行。 |
| 桌面启动失败 / `MODE_A_FAILED` | 宿主可能缺少 `xpra` 等组件，或图层路径不符合桌面串流要求。 | 取消失败的交接。重试前检查[桌面前提条件](#stream-the-optional-mode-a-desktop)和图层路径。桌面不可用时继续使用模式 B 预览。 |

<a id="verify-deliverables-and-scientific-limits"></a>

## 已知限制

- **淹没初筛。** 735 米水位示例是输入格网内基于地形的初筛结果。淹没范围到达 DEM 边缘时，格网外的情况仍需另行核实。
- **图册合并。** 图册导出生成保留地理坐标的独立图页。示例中的合并双页 GeoPDF 由宿主组装并核验。

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

### 可选的模式 A 桌面串流

模式 B 提供无界面的 QGIS 后台预览。模式 A 需要宿主上的 QGIS、Xvfb、带 HTML5 资源的 Xpra 和兼容查看器。请求获准的桌面交接前，先检查宿主能否提供交互桌面。交接前保存或放弃待处理的编辑。回到模式 B 使用桌面修改前，先提交审阅过的工程。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)
