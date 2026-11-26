# GIS 地形可视性

`terrain.visibility` 是围绕 GDAL 3.11 `ViewshedGenerate` 的受控 III-A 薄适配器。

首个切片支持：

- `viewshed`：输出 Byte GeoTIFF，像元值 `1` 可见、`0` 遮挡、`255` 未知。
- `line_of_sight`：输出 JSON，状态为 `visible`、`blocked` 或 `indeterminate`。

输入必须是工作区相对路径、单波段、自包含 GeoTIFF，并使用投影米制 EPSG CRS。Worker 拒绝地理坐标系、旋转网格、带比例/偏移的 DEM、不安全路径、符号链接、覆盖已有输出、网络访问和超出资源边界的请求。后端必须显式指定为 `gdal_viewshed`，不进行静默 GRASS fallback。

收据记录输入/输出哈希、网格身份、观察点和目标点地面高程、曲率/折光设置、后端版本及读回 QC。可视性是基于输入 DEM 与模型假设的结果，不代表现实安全或传播保证；科学验证仍未完成。
