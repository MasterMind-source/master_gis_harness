# V9 GIS 热插拔扩展

[English](README.md) | 中文

分析带时间戳的观测趋势，并用监测站数据验证卫星测量结果。每个示例包含未签名的 `descriptor.json`、独立的 Python `payload/` 和合成样本 `observations.json`。两个算子均在禁用网络的本地 `gis-oci-sci:v9` 镜像中使用 `gis.extension.invoke.v1`。

## 运行示例

在本地已安装仓库依赖且 OCI 引擎能访问固定版本的科学计算镜像时，从仓库根目录运行以下命令。

```sh
cd examples/v9-extensions
python3 -B -m unittest discover -s tests -p test_numerics.py
node --import tsx/esm --test --test-concurrency=1 tests/lifecycle.test.mjs
```

通过[生命周期辅助模块](lifecycle.mjs)的 `loadExample(id)` 加载候选扩展，再用 `trialExample(example, { params, inputs })` 提交样本字节。审阅 AST 审计和试跑结果后，将原始试跑回执与已认证审核者的决定传给 `confirmExample(example, trial, target, approval)`。验收测试使用测试用确认决定。在常规工作台中按能力标签发现已签名版本，再将标签与该版本的 `snapshot_id` 一同传给 `gis_extension_run_operator`。将输入别名 `observations.json` 映射到工作区相对路径。将 `artifact` 设为 `json` 或 `csv`，并提供新的工作区相对 `output_dir` 即可发布产物。

## 长时序分析

`long-term-time-series` 提供 `rs.time_series`、`time_cube` 和 `time_series.trend`。传入 4 至 2,000 条 `observations`，每条包含带 UTC 偏移量的唯一 ISO 时间戳 `timestamp` 及有限数值 `value`。气候态默认按 UTC 月份分组，指定 `period` 后按固定观测周期中从零开始的位置分组。序列产物包含距平及按总体标准差计算的标准化距平。标准差为零时，标准化距平为 null。

斜率以距最早观测的天数为时间单位。Theil–Sen 使用精确的成对斜率和残差中位数截距。Mann–Kendall 使用带并列值校正和连续性校正的正态近似，显著性水平由 `alpha` 指定，默认 0.05。分段回归独立拟合两条直线，每段至少包含 `min_segment_length` 条观测，默认为 3。只有 4 或 5 条观测时，将该参数设为 2。断点下标从零开始，指向分割后的第一条观测。正的 `delta_bic` 表示计入断点惩罚后仍倾向分段拟合。拟合的残差平方和为零时，`delta_bic` 为 null。

## 时空验证

`spatiotemporal-validation` 提供 `rs.quality` 和 `validation.spatiotemporal`。传入 `target` 和 `reference` 数组，记录包含带偏移量的 ISO 时间戳 `timestamp`、以 WGS84 度为单位的 `lat` 和 `lon`，以及有限数值 `value`。每条参考记录包含 `station_id`。算子对每条目标记录，在包含边界的 `time_tolerance_seconds` 和 `radius_m` 内为每个站点选取时间最接近的参考记录。时间差相同时选较早的记录。`weighting` 可设为 `nearest`、`inverse_distance`、带 `gaussian_sigma_m` 的 `gaussian`，或带站点权重映射的 `weights`。JSON 产物包含参与匹配的站点及归一化权重。两种产物均提供供绘图使用的时间戳、坐标、目标值、参考值和误差列。

Bias 按目标值减参考值计算，R2 是 Pearson R 的平方。ubRMSE 衡量误差的总体标准差。可选的 `triple_collocation` 输入包含已对齐的三个数组 `x`、`y` 和 `z`。三重配置法假设各来源误差彼此不相关，且与共同信号不相关。该方法报告各来源原单位下的误差标准差和线性信噪比。未定义的指标为 null。

## 添加示例

新增同级目录并提供描述文件、独立载荷和样本数据。复用生命周期辅助模块，并在[工作台测试](tests/lifecycle.test.mjs)中添加数值场景。测试和样本数据放在签名载荷之外。
