# GIS 专题图出图

`map.export_layout` 将分区均值渲染为 1260 × 840 PNG，图中显示分级图例、米制比例尺、波段和 EPSG 标识。传入统计时使用的 GeoPackage、`raster.zonal_statistics` 生成的 JSON、同一图层和分区 ID 字段、报告中的波段及新 PNG 文件名。工具在制图前核对数据文件哈希和分区 ID。

固定分级包括 ≤ 1.5、(1.5, 2.5]、> 2.5 和无数据。GeoPackage 需要使用米制 EPSG 投影坐标系，并包含有效的二维多边形或多面。输入为工作区中的独立本地文件。

启用插件需要配置系统 Python、QGIS 安装前缀、实测 PyQGIS 版本、允许的工作区根及资源上限。后端需要 Linux、GDAL、libseccomp 和支持 `O_TMPFILE` 的工作区文件系统。制图回执记录输入及输出 SHA-256，供项目关联与成果交付使用。
