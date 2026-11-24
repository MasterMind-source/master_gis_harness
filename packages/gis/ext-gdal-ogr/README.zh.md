# GIS GDAL/OGR Provider 适配器

`gis_ext_gdal_ogr.run` 提供四个固定算法：栅格信息读取、GeoTIFF 转换、显式 EPSG 与重采样的栅格 Warp，以及将指定矢量图层写入新的 GeoPackage。

适配器通过受管子进程调用部署中显式配置的 GDAL Python bindings。它拒绝任意 argv、SQL、表达式、URL/VSI 路径、任意驱动名和覆盖已有成果。成果发布前会重新打开并计算哈希。科学验证状态保持 `UNVERIFIED`。
