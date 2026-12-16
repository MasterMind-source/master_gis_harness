# GIS 流域提取

`hydro.watershed` 只消费 `gis-hydro-terrainflow` 生成的 `hydro-flow-bundle/1`，读取其中的 D8 流向和汇流 GeoTIFF，不重新处理 DEM 或重算流向。出口坐标必须是流向清单中的米制投影坐标，CRS 必须等价，工具不自动重投影。

吸附候选是最大距离内的有效像元中心，按欧氏距离最小优先，等距时按行号再列号升序。收据记录请求坐标、吸附坐标、行列号、欧氏吸附距离和搜索半径。坐标越界、CRS 或网格不一致、没有候选、清单成员被篡改或 D8 编码不受支持都会拒绝。

输出目录包含 `watershed.gpkg`、`basin-mask.tif`、`qc.json`、`provenance.json` 和 `manifest.json`。GeoPackage 包含 `basin` 面、带吸附信息的 `outlet` 点和每条盆内 D8 连接一条记录的 `network` 线。离开流域或终点的下游编号为 null，清单中显式记录 `network_threshold_cells: 1`。

流域掩膜中 1 表示所选出口的上游域，0 表示有效域外部，255 表示输入 NoData。面面积会与流域像元数乘像元面积核对。DEM 边界导致的上游截断写入 QC 和来源信息。成果是限定于当前 DEM 范围的工程分析输出，不构成水文真值认证。

## 模型使用提示

使用与网格同投影的出口。NumPy 与 GDAL 校验生产者版本 1.0.0 或 1.1.0、PySheds 0.5 来源及全图递推关系，无需加载生产插件。上限为 262,144 像元，输出预算最高 128 MiB，单文件输入预算单独配置。全连接线转成河网前须明确汇水面积阈值。
