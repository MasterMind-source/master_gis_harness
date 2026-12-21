# GIS 科研扩展

[English](README.md) | 中文

根目录 `lib/` 库可用于观测分析、网格重采样、空间建模和传感器 QA 解码。五个科研候选扩展提供未签名的描述文件、Python 载荷和合成输入，可离线运行。

已签名的 PyQGIS 算法和图形模型见 [QGIS Processing 示例](qgis-custom-processing/README.zh.md)。

## 运行科研样例

需要已安装依赖的仓库和本地 `gis-oci-sci:v9` 镜像。工作台验收测试直接读取模板并提供测试审批。

```sh
node --import tsx/esm --test --test-concurrency=1 scripts/gis-e2e/v9-phase1-extensions.test.mjs
```

### 从宿主操作启用

将以下流程接入宿主的**启用**操作。使用可信仓库和所选的 `demo.json` 样例，并将快照库、公钥 PEM 和私钥目录置于可写工作区之外。

1. 读取候选扩展的 `descriptor.json`，从 `demo.json` 选取样例。调用 `runExtensionTrial({ source, descriptor, params, inputs })`，用同级 `payload/` 作为 `source`，按 `input_alias` 传入 `input_file` 的字节。
2. 将通过的试跑审计与产物回读提交给已认证的审核人。在进程内保留原始回执，将它和批准决定传给 `confirmAndMountExtension({ storeRoot, keyDirectory, source, descriptor, trial, approval })`。接口为审核过的快照签名并启用。
3. 将返回的公钥 PEM 保存到宿主控制的 `publicKeyPath`。在工作台配置 `extensions.storeRoot`、`extensions.trustDomain: local-authoring`、`extensions.publicKeyPath` 和 `extensions.revocationPublicKeyPath`。默认本地快照库的两项 PEM 路径均指向同一文件。同级撤销日志、检查点和防回滚下限由宿主保管。
4. 用 `ExtensionSnapshotStore.resolveActive` 解析当前启用的快照。将其 ID 和签名清单 SHA-256 填入 `snapshot_id` 和 `expected_manifest_sha256`。调用 `gis_extension_run_operator` 时按别名提供工作区相对输入路径和扩展 ID。调用 `gis_format_decode` 时使用模板的 `decode` 字段和 `codec_extension_id`。选择新的工作区相对 `output_dir`。

## 科研模板

每份模板提供样例参数和输入别名。输入格式见下方算子和编解码器说明。

- [`long-term-time-series`](../../lib/operators/long-term-time-series/demo.json)
- [`spatiotemporal-validation`](../../lib/operators/spatiotemporal-validation/demo.json)
- [`conservative-grid-resampling`](../../lib/operators/conservative-grid-resampling/demo.json)
- [`spatial-ml-attribution`](../../lib/operators/spatial-ml-attribution/demo.json)
- [`cf-qa-scientific-codec`](../../lib/codecs/cf-qa-scientific-codec/demo.json)

## 长时序分析

`long-term-time-series` 提供 `rs.time_series`、`time_cube` 和 `time_series.trend`。样本输入别名为 `observations.json`。连接单个 DAG 产物时使用 `source` 别名。

- 提供 4 至 2,000 条 `observations`，每条包含带 UTC 偏移量的唯一 ISO 时间戳和有限数值 `value`。
- 气候态按 UTC 月份分组，指定 `period` 后按周期中从零开始的位置分组。零标准差组的标准化距平为 null。
- Theil–Sen 使用按经过天数计算的精确成对斜率和残差中位数截距。
- Mann–Kendall 使用带并列值和连续性校正的正态近似。默认 `alpha` 为 0.05。
- 分段回归拟合独立直线，`min_segment_length` 默认为 3。只有 4 或 5 条观测时设为 2。
- 断点从零计数并指向第二段首条观测。正的 `delta_bic` 倾向分段拟合。残差平方和为零时 `delta_bic` 为 null。
- 将 `artifact` 设为 `json` 或 `csv` 发布含距平和按总体标准差标准化距平的序列。

## 时空验证

`spatiotemporal-validation` 提供 `rs.quality` 和 `validation.spatiotemporal`。样本输入别名为 `observations.json`。连接单个 DAG 产物时使用 `source` 别名。

- 提供 `target` 和 `reference`，每条记录含带偏移量的 ISO 时间戳、WGS84 的 `lat` 和 `lon` 及有限 `value`。
- 参考记录含 `station_id`。在包含边界的 `time_tolerance_seconds` 和 `radius_m` 内，每站选最接近的时刻。
- 时间差相同选较早记录。可用 `nearest`、`inverse_distance`、带 `gaussian_sigma_m` 的 `gaussian` 或站点 `weights`。
- Bias 为目标减参考。R2 为 Pearson R 的平方。ubRMSE 为误差的总体标准差。
- 可选 `triple_collocation` 传入对齐的 `x`、`y`、`z` 数组，要求误差彼此不相关，且与共同信号不相关。
- 三重配置法返回源单位下的误差标准差和线性信噪比。未定义指标为 null。
- 两种产物均含供绘图的时间戳、坐标、目标值、参考值和误差。JSON 还包含站点和权重。

## 守恒网格重采样

`conservative-grid-resampling` 提供 `raster.grid` 和 `resampling.conservative`。

- 输入 [grid.json](../../lib/operators/conservative-grid-resampling/grid.json) 包含 `epsg`、`bounds`、从北向南逐行排列的 `values` 和 `nodata`。
- GeoTIFF 使用 `source.tif`，须为北向上的单波段 PixelIsArea 栅格，位深不超过 32，内嵌 EPSG，可设 NoData。
- 指定 `target_epsg`、西南东北顺序的 `target_bounds`，并在 `target_shape`、`target_resolution` 中选择一项。
- 形状为 [行数, 列数]。分辨率为 [dx, dy]，须整除边界跨度。每个网格最多 10,000 格。
- 算子加密网格边界，在局部椭球等积投影中计算相交面积。网格范围需要连续。
- 目标值按有效重叠面积加权。JSON 提供各格的 `valid_area_m2` 与覆盖率，无有效覆盖的网格值为 null。
- `source_integral` 积分范围为目标覆盖区，`full_source_integral` 涵盖所有有效源格。
- `relative_mass_error` 用积分差的绝对值除以重叠区源值绝对值的积分。
- 目标值乘以有效面积可重建 `target_integral`。总体 `valid_coverage` 为有效面积除以目标总面积。

## 空间机器学习归因

`spatial-ml-attribution` 提供 `stat.interpolation`、`geoai.tabular_ml` 和 `geoai.attribution`。

- 将 [kriging.json](../../lib/operators/spatial-ml-attribution/kriging.json) 映射到 `observations.json`，设置 `mode: "kriging"`。
- `coordinates` 与 `targets` 使用单位一致的平面坐标。样本坐标须唯一并与 `values` 对齐。
- `variogram` 默认为 `spherical`，也可用 `exponential`。零块金拟合返回经验分箱、预测值和方差。
- 将 [attribution.json](../../lib/operators/spatial-ml-attribution/attribution.json) 映射到 `observations.json`，设置 `mode: "attribution"`。
- 提供平面 `coordinates`、对齐的 `values` 和命名的 `covariates` 列。坐标作为特征 `x` 和 `y`。
- 固定种子的直方图梯度提升报告拟合及空间分块交叉验证的 R2 和 RMSE。
- 排序后的 `feature_importances` 含 `feature`、以 RMSE 为单位的留出折平均置换重要性 `importance` 和标准差 `std`。
- 每项 `pdp` 含 `feature`、`grid_values` 和 `average`，两组数组可作为 `map.statistics.chart` 的横纵数据。

## CF-NetCDF4 和 HDF5 传感器 QA 编解码器

`cf-qa-scientific-codec` 注册 `netcdf` 与 `hdf5`，由 `gis_format_decode` 调用。

- 将 [sensor.nc](../../lib/codecs/cf-qa-scientific-codec/sensor.nc) 或 [sensor.h5](../../lib/codecs/cf-qa-scientific-codec/sensor.h5) 以 `source` 别名提交试跑。
- 创建试跑时，将 `format`、`variable`、从零开始的 `time_slice` 和 `crs` 放入 `params.trial_selection`。
- 工作台调用使用显式 `codec_extension_id`、快照标识及下方的顶层解码选择器。
- 数据和 QA 采用对齐的 [时间, y, x] 数组及规则坐标轴。NetCDF 使用维度坐标变量及 CF CRS 元数据。
- HDF5 数据须带 `epsg` 属性，坐标数据集默认为根下的 `x` 和 `y`，或由 `x_coordinates` 和 `y_coordinates` 指定。
- QA 类别通过位偏移、位宽和允许编码指定。先屏蔽填充值，再应用 `scale_factor` 和 `add_offset`。
- 分块 Float64 GeoTIFF 使用 NaN 作为 NoData。结果记录源摘要、选择器、QA、解包参数、网格和回读证据。

```json
{
  "input_path": "sensor.nc",
  "output_dir": "sensor-results",
  "format": "netcdf",
  "codec_extension_id": "cf-qa-scientific-codec",
  "variable": "temperature",
  "time_slice": 1,
  "crs": "EPSG:4326",
  "level": "none",
  "target_grid": "native",
  "codec_params": { "qa_variable": "quality", "bit_offset": 2, "bit_width": 2, "keep_codes": [1] }
}
```

从已批准版本取得 `snapshot_id` 和 `expected_manifest_sha256`，用于锁定调用的版本。

## 添加科研样例

将样例输入与 `demo.json` 放在描述文件旁。只将需要签名的工作进程文件放在 `payload/` 下。
