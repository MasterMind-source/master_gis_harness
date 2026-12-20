# QGIS Studio 与专业制图

[English](qgis-studio.md) | 中文

为受信的本地项目启用 `gis-qgis-studio`，使用 `gis-qgis-layout-bridge` 与同一项目交换图层样式和布局模板。需要同时编辑项目和生产地图时，将 QGIS 包和专业制图包搭配使用。

## 在 Mode B 预览并选取要素

在 QGIS 预览中打开 Session 内获准的相对路径 `.qgz` 文件。Mode B 在单个 Qt 线程离屏渲染，丢弃被新项目修订或新渲染请求取代的帧。选中可见要素并附加到对话。宿主在接收选取结果前，对照当前项目核验 `revision`、`layerId`、`dataDigest` 和 `fid`。选取过期时，刷新图像后重新点选。

预览编辑保存在内存中。工作进程崩溃会使先前帧失效，恢复成功时重新加载已保存项目。独立的 QGIS 配置隔开设置和缓存。此进程没有用于隔离不受信 QGIS 内容的操作系统沙箱，务必只打开受信的项目、图层与样式文档。参见[渲染与选取](../../packages/gis/qgis-studio/README.zh.md#rendering-and-selection)。

## 在 Mode A 交互编辑

部署包含 QGIS、Xvfb 和 `xpra`，或包含 QGIS、Xvfb 以及 `x11vnc` 与 `websockify` 两者，且 Web 宿主提供对应查看器时，Mode A 可串流受管理的 QGIS 桌面。缺少这些依赖时，桌面串流默认不可用。Mode B 仍可使用。访问串流需核验 Session 所有者、来源和绑定项目及租约世代的短期一次性票据。

交接要求预览无待处理修改。如果有未保存的编辑，先导出所需的样式或布局文档，再关闭并重新打开已保存项目。切换期间宿主持有同一把本地 `.qgz` 咨询式单写者锁。Mode A 写入私有副本。提交时验证副本，将当前项目的 SHA-256 与原始摘要比较，再原子替换已保存归档并重新加载 Mode B。比较并交换（CAS）冲突会保留当前归档。私有桌面工作区中的数据改动会被丢弃。参见[桌面交接](../../packages/gis/qgis-studio/README.zh.md#desktop-handover)和[串流配置](../../packages/gis/qgis-studio/README.zh.md#desktop-streaming)。

## 生产与检查地图

- [`gis-map-styling`](../../packages/gis/map-styling/README.zh.md)应用矢量和栅格样式并检查 QML/SLD 文档。[`gis-map-layout`](../../packages/gis/map-layout/README.zh.md)布置主图框、插图和图例，并交换 QPT 模板。
- [`gis-map-labeling`](../../packages/gis/map-labeling/README.zh.md)使用 QGIS 标注引擎避让碰撞，并支持曲线标签及带光晕的中日韩文字。[`gis-map-atlas`](../../packages/gis/map-atlas/README.zh.md)按覆盖要素生成分页和索引图，并按配置导出高分辨率栅格、矢量 PDF/SVG 和 GeoPDF。
- [`map-production`](../../packages/gis/map-production/README.zh.md)组合样式、标注、布局和图集步骤，可使用已验证的点选结果。[`map-compliance`](../../packages/gis/map-compliance/README.zh.md)按固定规则包检查，始终返回 `legalStatus: UNKNOWN`。规则匹配仅记录该项检查结果。正式发布需单独进行法律审查。
