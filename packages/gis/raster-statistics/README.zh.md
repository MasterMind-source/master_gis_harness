# GIS 栅格统计

`raster.band_statistics` 对选定 GeoTIFF 波段做全体有效像元统计。 `raster.zonal_statistics` 用 OGR/GEOS 计算像元与 GeoPackage 多边形的相交面积，报告有效相交像元数、覆盖权重、有效面积、加权总和与均值，以及有效值范围。

分区统计接受相同 CRS 的米制正北向栅格和有效二维多边形，分区标识须唯一。统计应用声明的 NoData 与 GDAL 掩膜。JSON 报告通过原生 Session 回执绑定 SHA-256，可在工作台下载并关联到项目。

部署使用 Linux 系统 Python、GDAL、GEOS、NumPy 和 libseccomp，配置可信根目录及输入、像元、分区、叠加、输出、时间和内存预算。会话须有工作区写权限。
