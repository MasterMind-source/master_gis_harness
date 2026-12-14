# GIS 核心地图制作

`map.produce` 将单波段 GeoTIFF 渲染为固定 1260 × 840 PNG，包含显式分级图例、米制比例尺、标题和 EPSG 标识。同 CRS 的 GeoPackage 面图层使用轮廓叠加，保留可见的栅格分级颜色。必填样式支持 `map.create_style` 输出的 schemaVersion 1 JSON（`upperBounds`、`classes` 和 `noData`），也支持原有的 `breaks`、`labels`、`colors` 和 `noData` 格式。分级边界归入较低一档，超出最后一条边界的值归入最高一档。

该工具只负责受控符号化、版式和成果 QC，不修改栅格值，不承担分类算法、制图综合、标签避让或法定审图。输入和输出都限制在 Session 工作区，回执记录每个输入及 PNG 的 SHA-256。

启用插件需要配置系统 Python、QGIS 安装前缀、实测 PyQGIS 版本、允许的工作区根及资源上限。后端需要 Linux、GDAL、libseccomp 和支持 `O_TMPFILE` 的工作区文件系统。
