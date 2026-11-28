# `@deepseek-ai/dsh-gis-pointcloud-surface`

首个交付切片只提供 `pointcloud.surface` 的 `dsm` 操作：使用 PDAL 2.9.3
`writers.gdal` 的 `max` 聚合，在显式网格、半径、投影米制 CRS 和 NoData 合同下生成
GeoTIFF。输入来自授权 Session 工作区，输出为不可覆盖的新文件，并返回包含哈希、网格
元数据和独立读回结果的收据。

0.1.0 不启用 DTM/CHM。科学有效性、树冠解释、地面分类质量和 Windows 运行仍分别标为
`UNVERIFIED`/`NOT_RUN`。
