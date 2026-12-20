# QGIS Studio 与专业制图

[English](qgis-studio.md) | 中文

为受信的本地项目启用 `gis-qgis-studio`，使用 `gis-qgis-layout-bridge` 与同一项目交换图层样式和布局模板。需要同时编辑项目和生产地图时，将 QGIS 包和专业制图包搭配使用。

## 在 Mode B 编辑项目

在 QGIS 预览中，从 Session 工作区选择已获准的 `.qgz` 或 `.qgs`。切换项目时，Studio 先关闭当前工作进程，并保留已写入磁盘的草稿。请只打开受信的项目、图层和样式文档。Mode B 使用独立的 QGIS 配置存放设置和缓存，在操作系统沙箱外运行。

可调整图层透明度、色带和分类方式，也可用表达式筛选矢量图层。在属性表或地图中选取要素，两处会同步显示选中状态。可将已核验的选取附加到对话。若编辑项目后选取已过期，刷新视图后重新点选。可检查打印布局元素，并通过相应控件微调文字、地图范围或比例尺。参见[渲染与选取](../../packages/gis/qgis-studio/README.zh.md#rendering-and-selection)。

可保存的编辑会更新用于崩溃恢复的草稿，已保存的项目文件保持原样。工作进程重启或重新打开项目后，可选择**恢复草稿**加载匹配的草稿，或选择**丢弃草稿**回到已保存的项目。Studio 在恢复或发布前核对已保存项目的摘要。选择**保存工程**可发布编辑后的项目并清除草稿。参见[项目切换与恢复](../../packages/gis/qgis-studio/README.zh.md#switch-projects-and-recover-edits)。

## 使用可选的 Mode A 桌面串流

Mode A 需要 QGIS、Xvfb、支持 HTML5 的 Xpra，以及嵌入应用提供的查看器。宿主通过私有 Unix 套接字转发串流。桌面组件不可用时，可继续使用 Mode B。桌面仅向通过来源校验的 Session 所有者开放，并要求提供绑定当前项目租约的短期一次性票据。参见[串流配置](../../packages/gis/qgis-studio/README.zh.md#desktop-streaming)。

将 `.qgz` 项目交接至 Mode A 前，先保存或丢弃待处理的修改。Studio 在切换期间持续持有写入锁，桌面编辑在私有副本上进行。提交时先验证副本并核对原摘要，再发布项目并重新加载 Mode B。图层数据副本上的改动会被丢弃。参见[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)。

<a id="run-qgis-processing-recipes"></a>

## 运行 QGIS Processing 配方

QGIS Processing 工具提供 45 项内置配方，涵盖矢量、栅格、地形、水文与制图。对采用米制投影坐标系的 DEM，流域配方可输出填洼后的高程栅格、D8 流向、汇流累积量、流域标签、河段和摘要，也可按需输出出水口点。多输出配方逐一校验文件，并一次性原子发布整个目录。参见 [Processing 参考](../../packages/gis/ext-qgis-processing/README.zh.md#usage)。

经审查的 QGIS Python 脚本和 `.model3` 模型可作为签名的 Processing 扩展激活。调用时显式选择已启用的快照。执行前，宿主核查所选脚本的导入或模型的子算法是否受支持。Processing 在离线 OCI 沙箱中加载该文件，并在发布前独立回读成果。参见 [Processing 扩展配置](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)。

## 生产与检查地图

配置获准的资产注册表后，可按资产 ID 应用 QML 样式和 QPT 布局。激活或回滚资产包后，后续未固定快照的请求即可使用对应资产，无需重启 Studio。要复现运行结果，可固定版本或快照。Studio 和地图生产服务会记录所应用资产的确切标识与摘要。参见 [Studio 制图](../../packages/gis/qgis-studio/README.zh.md#cartography)。

- [`gis-map-styling`](../../packages/gis/map-styling/README.zh.md)应用矢量和栅格样式并检查 QML/SLD 文档。[`gis-map-layout`](../../packages/gis/map-layout/README.zh.md)布置主图框、插图和图例，并交换 QPT 模板。
- [`gis-map-labeling`](../../packages/gis/map-labeling/README.zh.md)使用 QGIS 标注引擎避让碰撞，并支持曲线标签及带光晕的中日韩文字。[`gis-map-atlas`](../../packages/gis/map-atlas/README.zh.md)按覆盖要素生成分页和索引图，并按配置导出高分辨率栅格、矢量 PDF/SVG 和 GeoPDF。
- [`map-production`](../../packages/gis/map-production/README.zh.md)组合样式、标注、布局和图集步骤，可使用已验证的点选结果。[`map-compliance`](../../packages/gis/map-compliance/README.zh.md)按固定规则包检查，始终返回 `legalStatus: UNKNOWN`。规则匹配仅记录该项检查结果。正式发布需单独进行法律审查。
