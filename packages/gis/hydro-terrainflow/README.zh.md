# GIS 水文流向与汇流

调用 `hydro.terrainflow` 时传入工作区内的米制单波段 DEM GeoTIFF、`vertical_unit_to_metre: 1` 和新输出目录 `output_dir`。输入网格采用米制投影、正北朝向和方形像元。GeoTIFF 坐标系键须声明 EPSG 定义，或与唯一的 EPSG 定义完全匹配。Linux 环境使用 GDAL、PySheds 0.5、NumPy 2.3.5 和 libseccomp，上限为 262,144 个像元。

D8 从北顺时针编码为 64、128、1、2、4、8、16、32。流向 0 表示有效域边界的终点，255 为 NoData。汇流以像元为单位并包含当前像元，汇流 0 为 NoData。边界标志 1 表示终点，2 表示该像元或任一上游贡献像元接触栅格边缘或 NoData，3 同时满足两项，255 为 NoData。

后端在私有副本上填洼并以 0.00001 米增量疏导平地，保留原始高程和缺测区。全平 DEM 或预处理后仍无有效出流的内部像元会触发拒绝。每次成功输出五张 GeoTIFF 及一份包含源文件和成果哈希的清单。

## 模型使用提示

filled.tif 为填洼结果，conditioned.tif 为疏导平地后的流向依据，均为双精度米制高程，缺测标为 NaN。整域一次计算，建议输出预算 64 MiB，单独配置输入字节数。PySheds 缺失或版本不符时拒绝运行。
