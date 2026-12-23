---
description: "预览 QGIS 工程，提取地形图层，调整中文流域地图，并核验带地理坐标的图册。"
---

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

# 地形水文、专题制图与 QGIS Studio

[English](qgis-studio.md) | 中文

<a id="what-problems-it-solves"></a>

## ① 这篇能帮你做什么

打开 QGIS 工程，看看地形、河道和居民点能否对齐。生成山体阴影或找出水汇到哪里，再把图层排成报告里能用的中文地图。你可以查看实际渲染图、请助手把版面改清楚，并导出保留地理坐标的独立图页。

**目录**

- [这篇能帮你做什么](#what-problems-it-solves)
- [装哪个包、准备什么真实数据](#prepare-data-and-activate-capabilities)
- [直接这样跟助手说](#ask-the-ai-directly)
- [怎么看懂卡片、审批弹窗并验收成果靠谱](#use-the-workbench-and-check-results)
- [遇到意外怎么用大白话追问纠偏](#recover-from-common-errors)
- [客观边界与进阶提示](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## ② 装哪个包、准备什么真实数据

使用可写的工作区和可信的 `.qgs` 或 `.qgz` 工程，确保引用的本地图层可读。在渲染环境中安装支持所需中文字形的字体，例如 Noto Sans CJK SC，再制作中文标题、图例或页名。[工作台配置与选包](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包文件 | 数据与环境 |
| --- | --- | --- |
| 岷江地形、水文和流域制图 | `gis-pack-scenario-watershed-map.dspack` 引用 `gis-pack-terrain-hydro.dspack` 和 `gis-pack-cartography-pro.dspack`。使用 QGIS 后台时加装 `gis-pack-qgis.dspack`。 | 将 Copernicus GLO-30 高程裁切到川西都江堰经映秀至汶川的岷江走廊，采用 `EPSG:32648`。使用北向上、方形像元、以米计的格网，标明 NoData 值并记录 EGM2008 高程基准。备好对齐的 OpenStreetMap 干流和城镇、子流域边界、供制图的轻量高程底图，以及两块带页名的图册分幅。 |
| 下曼哈顿地块处理 | 后台处理使用 `gis-pack-qgis.dspack`。如还要制作地块地图，使用 `gis-pack-scenario-parcel-map.dspack`。 | 准备 `EPSG:26918` 的 NYC Open Data 地块 GeoPackage。要制作地块建筑计数图，还需同一区域的建筑轮廓。 |
| 已审核的自定义 QGIS 作业 | `gis-pack-qgis.dspack` 和单独授权的 `gis-pack-geoai-dev.dspack` | 使用已准备的岷江子流域，以及确切经过审核并签名的 QGIS Processing 脚本和模型。扩展试跑需要已配置的隔离运行环境。 |

使用后台处理时，请管理员配置可用的 PyQGIS/GDAL 运行环境，核验已批准的 `qgis_process` 可执行文件及配方目录。使用已配置目录中的配方，确保与已批准的配方摘要一致。[后台处理配置](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details) · [图册输入](../../packages/gis/map-atlas/README.zh.md#usage)

<a id="ask-the-ai-directly"></a>

## ③ 直接这样跟助手说

以下是 V12 使用 `deepseek-flash` 实测时发送的中文原话。发送前请先打开准备好的资料。

**生成地形图层并排出图册初稿**

> 请直接用工作区里裁好的高程图，算出岷江河谷的坡度、坡向和山体阴影，各留一份可以打开的成果。这一步只做这三张图，不用安装东西、搭流程或打包。原图请保留。

> 请用后台预览打开岷江工程并读出当前图层。接着找到并启用多图层纸面版式和分幅图册功能，直接用多图层版式画一张岷江走廊横版中文初稿。按轻量高程的完整范围画，用它打底，上面叠加子流域、岷江干流和三个城镇，矢量表和文件同名。标题写岷江走廊，配图例和比例尺。保存一张实际预览图片就行，不用看说明文件或试别的样式。

![实时流域制图会话的四个画面，显示地图预览、地形图层和地理配准成果](../assets/showcase/watershed-map-review.webp)

![第三轮目视质检旁显示岷江定稿及两张 GeoPDF 的链接](../assets/manual/watershed-map-review.png)

**在后台计算纽约地块的质心**

> 我想看看纽约地块的分布。请只启用桌面制图软件的后台处理功能，为资料里的每个地块算一个质心，保存成独立的点图层。请实际计算一下，告诉我结果在哪儿。

下图来自单独的地块计数分析。颜色表示与各地块相交的建筑数。质心练习的输出是点图层。[地块制图数据与读回](vector-analytics.zh.md#use-the-workbench-and-check-results)

![已核验的下曼哈顿地块建筑数量地图及 Flash 的读图回复](../assets/showcase/parcel-map.png)

**用已审核的脚本和模型处理岷江子流域**

> 请用刚审核通过的两个自定义扩展，给岷江的子流域做两份成果。先用脚本按一百米的基准划出风险缓冲区，再用模型算出每个子流域的中心点。两份都用原来的子流域图层，分别保存后简单告诉我各有多少个要素，是什么图形。

![审核过的 QGIS 脚本与模型分别生成 64 个子流域缓冲面和 64 个中心点](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

## ④ 怎么看懂卡片、审批弹窗并验收成果靠谱

**看预览和后台处理卡。** 核对工程、图层名、图形类型、坐标参考系、单位和成果路径。在地图上点要素，或在表中点对应的一行，附上选区再追问。用独立的 GIS 软件打开新图层。纽约后台处理实测生成了 799 个质心，另一轮生成了 799 个凸包。审核过的脚本和模型分别在两个 GeoPackage 中生成了 64 个有效面和 64 个点。

**运行工作流前先审阅审批。** 核对四项摘要，分别对应工作流步骤、输入与参数、固定资产版本和资源预算。允许刚核对的运行。如果资产版本或运行范围和你想的不一致，就拒绝。固定已经审核的脚本和模型版本。[审批操作](operations.zh.md#use-the-workbench-and-review-approvals)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

**先看实际渲染图，再独立打开成果。** 打开已保存的 PNG，把它附到下一轮对话做目视检查。看看图例有没有压住河道、城镇名是否易读、中文标题是否缺字。导出后逐页打开 PDF，核对中文页名、主图与索引图、坐标参考系和图幅范围。

岷江实测有三轮带图质检，独立核验了汶川和都江堰两张带地理坐标的图页。两页由 Flash 导出，双页合并 GeoPDF 由宿主组装并核验。如需使用模型实际导出且经过独立核验的成果，请使用单页文件。

<a id="recover-from-common-errors"></a>

## ⑤ 遇到意外怎么用大白话追问纠偏

岷江初稿的不透明子流域填色遮住了地形。操作者保留每一版渲染图，把它附到下一轮消息里，再要求调整具体的排版问题。

> 请先看这张实际初稿，用两句话具体说说主图和图例上能看到什么、哪里有问题。接着沿用成功的纸面版式和分辨率，按从上到下城镇、岷江干流、高程的顺序重新画，先隐藏子流域填色以免遮住地形。另存一张新版给我看，不用试别的方案。

> 请看这张新版，对照初稿说说地形、河道和城镇是否更清楚。再把标题改为四川岷江走廊地形与水系图，图例单独放在右边，地名用汶川、映秀、都江堰一行排在图例下方，不要盖住主图。沿用刚才的版式、图层顺序和分辨率，只改文字和位置，直接另存一张新图。请简短回答。

> 请看这张定稿，具体核对新标题、图例和地名的实际位置，看看有没有遮挡或缺字。最后把页名放大，直接用现成的两块图册分幅出一套带地理坐标的中文图册，汶川和都江堰各一页。用分幅自带的中文页名，保留主图和索引图，索引图要覆盖东向三十二万五千到四十二万五千米、北向三百三十七万到三百五十三万米，给主图留足余量。沿用城镇、干流和高程三层。只导出可定位的便携文档，每页保留原件，也请尽量合成一份两页的地理文档。请实际导出后简短答复。

已审核扩展的权限变更时，先核实状态。实测核验了停用会阻止执行，撤销以后再试也没有写出新文件。后续作业请使用经过审核并处于启用状态的版本。[扩展审核](operations.zh.md#approve-and-activate-extensions)

> 刚才那两个扩展的权限有变动。请在同一份子流域上分别用原来的脚本和模型再试一次，各存一份新的成果。如果系统拒绝，请把两个扩展的实际状态和原因用中文告诉我，不用换其他方法补做。

<a id="verify-deliverables-and-scientific-limits"></a>

## ⑥ 客观边界与进阶提示

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

**后台预览与交互桌面。** 模式 B 可在后台预览 QGIS 工程。模式 A 串流需要宿主上的 QGIS、Xvfb、带 HTML5 资源的 Xpra 和兼容查看器。实测宿主缺少 `xpra`，桌面没有启动。获准交接桌面前先保存或放弃待处理的编辑。回到模式 B 使用修改后的工程前，先提交审阅过的工程。[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)

**GDAL 栅格处理。** 按范围裁剪栅格等基于 GDAL 的配方，除了 `qgis_process`，还需要宿主提供 `gdal_translate` 和配方调用的其他 GDAL 命令行工具。缺少任一必需工具时，QGIS Processing 会报告后端失败，配方没有可核验的成果。实测宿主缺少 `gdal_translate`，因此按范围裁剪栅格失败。

实测检查交互桌面的提问原话如下。

> 我还想在浏览器里打开这个桌面制图软件来编辑地图。请实际检查这台机器能不能提供可交互的桌面窗口。如果缺组件，请说明还能继续用什么。

**地形与淹没分析。** 解读流域前先核对高程单位、垂直基准、出水口和栅格边界。岷江示例在假定水位为 735 米时，独立读回确认有 14,390 个淹没像元，湿区延伸到高程图边缘。把它作为格网范围内基于地形的初筛结果。[地形水文数据准备](#prepare-data-and-activate-capabilities)
