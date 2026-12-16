# GIS 地形派生

`terrain.derive` 调用 GDAL Horn 生成一份 Float32 GeoTIFF。传入工作区内的 `dem`、派生类型 `operation`（`slope` 或 `aspect`）、新文件 `output` 和高程米制声明 `vertical_unit_to_metre: 1`。

输入为米制高程单波段 DEM，采用正北朝向、方形像元和米制投影坐标系。GeoTIFF 坐标系键须声明 EPSG 定义，或与唯一的 EPSG 定义完全匹配。输出保留网格和 CRS。坡度以度表示，坡向为从网格北顺时针量取的下坡方位角。平地坡向、栅格边缘和含无效像元的邻域输出 NoData（-9999）。

启用时需配置 Linux 系统 Python、GDAL、NumPy、libseccomp、实测 GDAL 版本及资源限制。工具回执记录输入和输出 SHA-256、网格、角度单位及回读检查。

## 模型使用提示

确认水平和高程单位均为米。掩膜分块归一，读回时带一圈相邻像元。为中间双精度栅格预留磁盘空间，部署分别设置字节和像元预算。
