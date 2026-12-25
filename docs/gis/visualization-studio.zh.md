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

<a id="map-selection-and-visual-review"></a>

## 2D 选区联动与附图审阅

1. 在地图预览中选择要素，或在属性表中选择对应行。点击**添加选择到对话**，发送前核对草稿附件名称。
2. 若都江堰选区已过期，移除旧附件，点击**清除并重选**，再选择映秀并附加。发送时，宿主重新核对文件摘要与工作区修订号。核对回复是否准确识别映秀镇，且与当前源记录一致。
3. 统计局部数量时，指明空间子集，例如岷江缓冲带或子流域连接成果。1 千米缓冲带示例筛出 13 个居民点，空间连接保留 312 个有名居民点，未匹配数为 0。对照源数据核验地名、要素类型与数量。派生任务执行前先核对四项审批摘要。[审批基础](operations.zh.md#use-the-workbench-and-review-approvals)

> 请告诉我附件记录的名称和要素类型。

![地图和属性表中选中的川西居民点](../assets/manual/map-feature-selection.png)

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

<a id="stream-the-optional-mode-a-desktop"></a>

## 可选 Mode A 桌面串流

Mode B 提供无界面 PyQGIS 预览与 Processing。使用 Mode A 串流时，准备图层路径相对工作区的 `.qgz` 工程，并配置宿主 QGIS、Xvfb、带 HTML5 资源的 Xpra 与兼容查看器。交接前先探测助手程序，并保存或放弃 Mode B 的待处理编辑。

Mode A 在私有副本上编辑，期间暂停 Mode B 的预览和编辑。保存桌面改动后提交已审阅的副本，也可取消交接并丢弃副本。提交或取消成功后，Mode B 会以新工程修订号重新载入。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 地图、属性表或地表选区过期 | 草稿引用旧选区，或地表选点倒计时在发送前结束。 | 移除旧附件，清除选区并重新拾取，在有效期内发送。 |
| 地形查看器无法打开或授权 | 浏览器不支持 WebGL2，或 GLB 摘要未获批。 | 换用 WebGL2 浏览器，并对照回执核对已批准的 GLB 与查看器摘要。 |
| 初稿地形被遮挡 | 子流域填色不透明。 | 隐藏填色，将城镇与干流置于 DEM 上方并重新渲染。 |
| 中文缺字或标注重叠 | 字体覆盖不足或版面拥挤。 | 在渲染环境安装中文字体，调整标注或版式后重审 PNG。 |
| GeoPDF 回读地理配准不一致 | 页面 CRS、主图或索引图范围、宿主组装结果与已审版式不一致。 | 核对两处地图项，独立重开每张单页 GeoPDF，再重新组装并核验合并文件。 |
| 范围裁剪失败并返回 `BACKEND_ERROR` | `gdal:cliprasterbyextent` 使用 `qgis_process`，且可能需要原生计算进程的 `/usr/bin:/bin` PATH 中存在 `gdal_translate`。 | 运行 `gis-doctor` 或启动器环境体检，比对宿主与计算进程的 PATH 检查结果并补齐命令。 |
| `DIRTY_PROJECT` | Mode B 预览有待处理编辑。 | 保存或放弃这些改动后重新交接。 |
| `MODE_A_UNAVAILABLE` 或 `MODE_A_FAILED` | 缺少 `xpra` 等助手程序通常报告 `MODE_A_UNAVAILABLE`。桌面启动过程中或启动后的故障可报告 `MODE_A_FAILED`。 | 核对 [Mode A 要求](#stream-the-optional-mode-a-desktop)，包括工程格式和路径。若已开始交接，取消并返回 Mode B。 |
| `CAS_CONFLICT` 或 `WRITE_UNKNOWN` | 原工程已变化，或写入结果未知。 | 冲突时取消副本并检查原件。结果未知时停止编辑，核验已保存文件后再打开。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

附图审阅检查目标比例下可见的内容。GIS 文件的几何、CRS 与范围须独立核验。地形拾取描述已登记网格在局部坐标框架中的位置。GeoPDF 导出带独立地理配准的单页文件，由宿主组装所需的多页文件并最终回读。

`qgis_process` 用法见 [QGIS 目录配方](domain-recipes.zh.md#qgis-catalog-recipes)，签名自定义脚本与模型见[创造模式](creation-mode.zh.md#author-and-trial-extensions)。
