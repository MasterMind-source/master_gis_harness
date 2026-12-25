---
description: "执行地形派生与视域分析，在 QGIS 工作室修订中文流域图册，并运行目录配方与自定义脚本。"
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# 地形水文、专题制图与 QGIS Studio

[English](qgis-studio.md) | 中文

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 2（地形与制图）**与**能力体系 5（QGIS 工作室与开源生态）**：覆盖 DEM 派生、视域与流域分析、Mode B 版式修订与 GeoPDF 图册导出、QGIS 后台配方、已审核自定义脚本/模型，以及可选 Mode A 桌面串流。

**目录**

- [前提与整合包](#prepare-data-and-activate-capabilities)
- [地形派生、视域与水文](#ask-the-ai-directly)
- [地图版式与图册导出](#produce-and-check-maps)
- [QGIS 后台处理与自定义脚本](#run-qgis-processing-recipes)
- [成果核验](#use-the-workbench-and-check-results)
- [故障排查](#recover-from-common-errors)
- [运行边界与 Mode A 桌面](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提与整合包

准备可写工作区、本地图层可读的可信 `.qgs`/`.qgz` 工程，以及带中文字形的渲染字体（如 Noto Sans CJK SC）。[工作台配置](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包 | 数据与环境 |
| --- | --- | --- |
| 岷江地形、视域、水文与图册 | `gis-pack-scenario-watershed-map.dspack`（引用 `gis-pack-terrain-hydro` 与 `gis-pack-cartography-pro`）；QGIS 后台加装 `gis-pack-qgis.dspack` | 裁切至 `EPSG:32648` 的 Copernicus GLO-30 DEM（北向上方形米制像元、声明 NoData 与 EGM2008 基准）、对齐的 OSM 干流/城镇、子流域、制图轻量 DEM 及两个带页名的图册分幅。 |
| 下曼哈顿地块后台处理 | `gis-pack-qgis.dspack`；制图加装 `gis-pack-scenario-parcel-map.dspack` | `EPSG:26918` 的 NYC Open Data 地块（计数图另需建筑轮廓）。 |
| 自定义 QGIS 脚本与模型 | `gis-pack-qgis.dspack` + 单独授权的 `gis-pack-geoai-dev.dspack` | 岷江子流域图层与隔离运行环境中已审核签名的脚本/模型快照。 |

<a id="ask-the-ai-directly"></a>

## 地形派生、视域与水文

### 坡度、坡向、山体阴影与流域

1. 打开岷江工程，核对 DEM、河道与居民点对齐情况，以及高程单位、垂直基准、NoData 掩膜、出水口与范围。
2. 分别派生坡度、坡向与山体阴影栅格并保留源 DEM。
3. 在投影 DEM 上执行汇流分析与流域划分，对照河道地形检查出水口位置。[水文配方与限制](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)

> 用裁剪后的岷江 DEM 计算坡度、坡向和山体阴影。分别保存三个成果。

**预期结果。** 三份派生栅格可独立打开且与源 DEM 对齐。单独按 735 米水位初筛淹没时，14,390 个淹没像元延伸至 DEM 边缘。[初筛限制](#verify-deliverables-and-scientific-limits)

### 地形视域分析

1. 准备声明 CRS 与 NoData 的米制投影 DEM，选用 `gis-pack-terrain-hydro.dspack`。
2. 指定同坐标系观察点坐标、地面以上观察高度及显式最大距离（`max_distance_m`）。
3. 用 GDAL 或 QGIS 重开输出 GeoTIFF，核对尺寸、CRS 及可见/不可见像元统计。

> 请用 `data/dem-utm48n.tif` 做一张都江堰附近的通视范围图。观察点东 367700 米、北 3430040 米，观察高度 2 米，最远分析 5000 米，保存为 `sichuan-viewshed.tif` 并报告像元统计。

**预期结果。** 都江堰 5,000 米视域生成 335 × 335 的 `EPSG:32648` 栅格（可见 6,779、不可见 105,446、无数据 0），与独立 GDAL 复算逐像元一致；当前固定 GDAL 后端采用关闭曲率与零折射的直线通视模型。

![都江堰 5,000 米通视像元统计与模型边界说明](../assets/manual/sichuan-viewshed.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

## 地图版式与图册导出

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

### Mode B 预览与初稿渲染

1. 在 Mode B 打开岷江工程，启用多图层版式与图册工具，横版范围设为轻量高程栅格全幅。
2. 叠加子流域、岷江干流与三个城镇，设置标题「岷江走廊」并添加图例和比例尺。
3. 保存初稿 PNG 并目视检查后再提修改要求。

> 用准备好的地形、子流域、干流和城镇图层绘制横版「岷江走廊」。添加图例和比例尺，保存为 PNG。

**预期结果。** 初稿完整覆盖地形范围，包含指定图层与整饰要素。

![岷江工程预览、地形图层和地理配准成果](../assets/showcase/watershed-map-review.webp)

### 附图修订与 GeoPDF 图册导出

1. 附上初稿 PNG；隐藏不透明子流域填色，按城镇、干流、高程从上到下排序。
2. 附上修改稿；将标题改为「四川岷江走廊地形与水系图」，图例单放右侧，「汶川、映秀、都江堰」单行排在图例下方并避开主图。
3. 附上定稿 PNG 检查缺字与遮挡，配置汶川与都江堰分幅页（索引图范围东 325,000–425,000 米、北 3,370,000–3,530,000 米）。
4. 分别导出单页 GeoPDF 并独立核对页名、主图/索引图、CRS 与范围。[图册导出](../../packages/gis/map-atlas/README.zh.md#usage)

> 检查附图有无标签重叠或中文缺字。使用已设置的索引图范围，为每个分幅单独导出一份 GeoPDF。

**预期结果。** 三轮附图审阅覆盖初稿、修改稿与定稿，导出汶川与都江堰两份带地理坐标的单页 GeoPDF。

![修改后的岷江地图及两张 GeoPDF 的链接](../assets/manual/watershed-map-review.png)

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## QGIS 后台处理与自定义脚本

### 目录配方运行

1. 核验 PyQGIS/GDAL、获批 `qgis_process` 可执行文件及配方目录摘要。[后台处理配置](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)
2. 将地块质心与凸包分别输出到独立 GeoPackage。

> 用 QGIS 计算纽约地块质心，将点图层另存为 GeoPackage。报告输出路径。

**预期结果。** 质心输出 799 个点，凸包输出 799 个多边形。

![按相交建筑数着色的下曼哈顿地块地图](../assets/showcase/parcel-map.png)

### 已审核脚本与模型

1. 在离线隔离环境中固定已启用且签名的脚本与 `.model3` 快照，执行前核对四项工作流审批摘要。[工作流审批](operations.zh.md#use-the-workbench-and-review-approvals)
2. 对原始岷江子流域分别运行 100 米缓冲脚本与中心点模型，独立重开核对几何数。

> 对原始岷江子流域运行已批准的 100 米缓冲脚本与中心点模型。分别保存成果并报告要素数。

**预期结果。** 脚本产出 64 个有效缓冲面，模型产出 64 个点。

![已批准的 QGIS 脚本和模型生成的岷江子流域成果](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

## 成果核验

1. 在预览卡与后台处理卡核对工程、图层名、几何类型、CRS、单位与输出路径；查询特定要素前先附加选区。
2. 用独立 GIS 读取工具打开栅格、矢量与单页 GeoPDF，核对几何、CRS 与地理配准范围。
3. 如需合并双页 GeoPDF，由宿主操作员基于已核验单页组装并逐页复核。

**预期结果。** 第三方 GIS 工具正常打开全部成果，几何、CRS 与地理配准完整无误。

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 初稿地形被遮挡 | 子流域填色不透明。 | 隐藏填色，将城镇与干流置于 DEM 上方并重新渲染。 |
| 中文缺字或标注重叠 | 字体缺字或版面拥挤。 | 在渲染环境安装中文字体，微调版面后重审 PNG。 |
| 范围裁剪失败 / `BACKEND_ERROR` | `gdal:cliprasterbyextent` 需 `qgis_process` 及原生 worker `/usr/bin:/bin` PATH 中可见的可选 `gdal_translate`（仅宿主 shell PATH 存在不够）。 | 运行 `gis-doctor` 或启动器体检对比宿主与 worker PATH，补齐命令后重试。 |
| `EXTENSION_NOT_ACTIVE` | 所选扩展快照已停用。 | 检查状态并选用已启用快照。[扩展管理](operations.zh.md#approve-and-activate-extensions) |
| `EXTENSION_REVOKED` | 签名快照已在锁内撤销。 | 停用该快照并审核替代版本。 |
| 桌面启动失败 / `MODE_A_FAILED` | 缺少 `xpra` 或图层路径不兼容。 | 取消交接，核对 [Mode A 要求](#stream-the-optional-mode-a-desktop)，期间继续用 Mode B 预览。 |

<a id="verify-deliverables-and-scientific-limits"></a>

## 运行边界与 Mode A 桌面

- **淹没初筛。** 735 米水位初筛仅覆盖输入 DEM 格网内，格网外情况需另行核实。
- **图册组装。** 导出生成独立地理配准单页，双页合并文件由宿主组装并复核。

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

### 可选 Mode A 桌面串流

Mode B 提供无界面 PyQGIS 预览与后台处理。交互式 Mode A 桌面串流另需宿主 QGIS、Xvfb、带 HTML5 资源的 Xpra 及兼容查看器。交接前先保存或放弃待处理编辑，回到 Mode B 前先提交已审阅的桌面修改。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover) · [返回总览](../../README.zh.md)
