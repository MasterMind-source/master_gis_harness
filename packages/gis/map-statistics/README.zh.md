---
description: "离线绘制统计图，并对数值观测值进行分级以生成专题地图图例。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-statistics

[English](README.md) | 中文

## 概述

离线绘制统计图，并对数值观测值进行分级以生成专题地图图例，支持固定版本的美国人口普查局州级地名录。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

标签缺字时返回 `CHART_FONT_REQUIRED`，不发布任何文件。可选择具备所需字体的获批渲染环境，或用受支持的等义标签并在报告中保留原文。

`map.statistics.chart` 由 `cartography-pro` 包提供。`parcel-map` 包包含 `cartography-pro`。如果 `gis-core` 配置只选用了 `foundation`，需再选择上述任一包才能使用图表工具。

`gis-map-statistics@0.1.0` registers `map.statistics.area_legend`. It builds a choropleth legend from published land or water area attributes for the 50 states, the District of Columbia and Puerto Rico.

<a id="deploy-and-invoke"></a>
## 部署与调用

工具结果的 `output.path`、`output.sha256` 和 `output.sizeBytes` 描述 `legend.json`。其他发布文件须逐项对照 `receipt.json` 核验。

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Set a canonical absolute `workspaceRoot` and approve one or more `inputs` entries with a relative `path` and `sha256`. Place the [original 2024 State Gazetteer ZIP](https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_state_national.zip) in `assets/`, create `runs/` and enable workspace writes. The supported digest is `608678c4b1aee5bd7577d7ee8754763af5b9c662d44cef23f30fead56d9284ae`. Credit the U.S. Census Bureau when reusing the data. [Source and units](https://www.census.gov/programs-surveys/geography/technical-documentation/records-layout/gaz-record-layouts/gaz24-record-layouts.html)

```json
{"input":"assets/2024_Gaz_state_national.zip","field":"ALAND","classCount":5,"output":"runs/land-legend"}
```

Choose `ALAND` or `AWATER` and request 2–12 equal-width classes. Each interval includes its lower bound. The final interval also includes its upper bound. Tied values stay together, zero is a valid area and constant data yields one class. Empty classes remain in the legend. The output stores exact rational thresholds in square metres and display labels rounded half up to three decimal places in square kilometres. Use the exact bounds or the GEOID-keyed `assignments.tsv` for map joins.

The tool writes `legend.json`, `assignments.tsv` and a versioned `receipt.json` with verified source history, method, counts and output hashes. The offline Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library ZIP and TSV input, Bubblewrap and GNU coreutils. The source budget is 16 KiB and the deadline is 30 seconds. The tool refuses output collisions and waits for worker exit on cancellation.

### 数值列或序列分级

`map.statistics.classify` 接受 `values`，或批准的 GeoJSON FeatureCollection `input` 和区分大小写的 `field`。在 `inputs` 中声明 GeoJSON 的 `assets/` 相对路径和完整 SHA-256。两种输入都需要指定未使用的 `runs/` 输出路径及 1 到 12 的目标类别数 `k`。

```json
{"values":[2,3,9,10,null,-999],"nodata":-999,"method":"jenks","k":2,"output":"runs/thematic"}
```

`equal` 对样本范围等距分级。`quantile` 按累计频数分级并将相同值归入同一类。`jenks` 对排序加权后的唯一值采用动态规划，计算 Fisher–Jenks 最优分级并返回方差拟合优度。同代价时选较早的断点。`stddev` 围绕均值以总体标准差为间距，保留落在样本范围内部的断点。

空值、缺失值、非有限数和显式 nodata 值不参与分类。属性列存在非数值时或没有任何有效观测值时拒绝请求。有效类别数受唯一值数量限制，常量序列生成一个闭区间。每类包含下界，最后一类也包含上界。分位数法和 Jenks 法的断点取下一类的第一个观测值，因此最后一类可以是单点。频率以有效观测数为分母。

`legend.json` 包含断点、类别、计数和频率。`assignments.tsv` 保留从 1 开始的输入行号，缺失值的类别索引留空。`receipt.json` 将 `gis.receipt.v2` 核验事实绑定到图例哈希，并记录两个输出文件的哈希。GeoJSON 文件最多 16 MiB，观测值最多 100,000 个。需要搜索时，Jenks 最多处理 2,048 个唯一值。

### 绘制统计图

原生 Linux 模式在 CPU `L1_BWRAP` 沙箱内离线渲染。显式选择 `L1_OCI` 模式时，使用固定版本的本地 `gis-oci-sci:v9` 镜像离线渲染。`sci` 镜像要求 OCI。绘图依赖 Matplotlib 3.10.x（无界面 Agg 后端）、NumPy 和 Pillow。如需显示中日韩文字标签，请在渲染环境安装 Noto Sans CJK 等受支持的字体。工具发现根据有效期内的 Doctor 结果报告核心 CPU 沙箱的就绪状态，绘图依赖由渲染器在执行时检查。

只有在 `error_distribution` 的残差不全相同时，渲染器才加载 SciPy，以绘制高斯核密度曲线和拟合正态曲线。此时缺少 SciPy 会返回 `CHART_SCIPY_REQUIRED`。

会话须可写，`workspaceRoot` 须为规范化的绝对路径，`runs/<name>` 输出路径须未被占用。在 Linux 上，工具会按需创建 `runs/`，拒绝符号链接目录和覆盖已有输出。提供内联 `chart` 数据或工作区 `source`，以及图标题和带单位的轴标签，再从 `png`、`svg`、`pdf` 中选择一种或多种不同格式。可选的 `memoryTierGiB`（1、2 或 4）和 `stagingBytes`（正整数字节数）用于设置沙箱资源配额。

```json
{"chart":{"type":"density_scatter","x":[1,2,3],"y":[1.2,1.9,3.1]},"title":"Temperature agreement","xLabel":"Reference (K)","yLabel":"Estimate (K)","formats":["png","svg","pdf"],"output":"runs/temperature-agreement"}
```

| 图表类型 | 输入与解读 |
| --- | --- |
| `line` | 提供对齐的数值数组 `x` 和 `y`，或各自带有 `x` 和 `y` 的命名 `series`。按输入顺序连接数据点。 |
| `bar` | 提供有序的 `categories` 和对齐的 `values`，或命名 `series`。每个序列的 `values` 覆盖所有类别。 |
| `scatter` | 提供对齐的数值数组 `x` 和 `y`，或各自带有 `x` 和 `y` 的命名 `groups`。 |
| `density_scatter` | 至少两对单位相同且顺序对齐的 `x` 参考值和 `y` 估计值。六边形网格以 Viridis 对数色阶显示样本数，并绘制 1:1 参考线。x 有变化时绘制最小二乘拟合线。任一序列为常量时，Pearson R 和 R² 返回 null。Bias、RMSE 和 ubRMSE 使用残差 `y − x`。 |
| `time_series` | 1 到 8 个命名序列。每个序列的 `points` 按时间严格递增，包含 `date` 和 `value`（null 留空），可附加 `band: {lower, upper}` 和 `climatology`。日期接受 ISO 日历日期或带偏移量的时间戳，图中按 UTC 显示。为序列设置 `trend: true` 可对有效观测拟合趋势线。可提供最多 8 个含 `date` 和可选 `name` 的 `breakpoints`。 |
| `box_plot` | 按显示顺序提供 1 到 12 个带 `values` 的命名 `groups`。箱体绘制四分位数和中位数，须线延伸到 1.5 倍四分位距内的最远观测值，标签标注样本数。启用 `jitter` 显示抖动观测点，启用 `showMean` 标注组均值。 |
| `error_distribution` | 提供有符号的 `residuals`（估计值减参考值）。概率密度直方图标记零值和均值。残差存在离散时，绘制高斯核密度、拟合正态曲线和均值 ± 1 个总体标准差。摘要包含 Bias、RMSE、ubRMSE、MAE，以及通过线性插值计算的 P5/P50/P95。 |
| `feature_importance` | 在 `features` 中提供名称唯一的 `name` 和 `importance`，可选非负的 `std`，或同时提供覆盖重要性数值的 `ci_low` 和 `ci_high`。条形按重要性降序排列。启用 `signed` 则按绝对值排序并按正负着色。`top_k` 可限定显示 1 至 30 个条形，默认最多 20 个。`method` 用于标注归因方法。 |
| `pdp` | 提供至少两个严格递增的特征网格值 `grid_values`，以及对齐的平均预测 `average`。可用非负的 `std` 绘制均值 ±1 个标准差的阴影带，用最多 50 条对齐的 `ice_curves` 显示个体预测，用 `rug_values` 标注观测特征分布。横纵轴分别标注特征和预测目标的单位。 |

图表最多接受 10,000 条观测。PDP 的网格和 ICE 预测共同计入该上限，分布短线可另用最多 10,000 个观测值。数值必须有限且绝对值至多为 `1e100`。同一序列、分组或特征列表中的名称必须唯一。Bias 为残差均值，ubRMSE 为去除 Bias 后残差的均方根。

图表采用 Okabe–Ito 和 Viridis 色板。PNG 按 300 DPI 渲染，SVG 保留可编辑文字，PDF 嵌入字体。发布前，工具在独立的离线核验中解码 PNG（最多 1,000 万像素），并检查 SVG 是否为静态内容，拒绝脚本、外部引用和 XML 实体声明。工具还会核验 PDF 签名、输出字节数和 SHA-256，并用输入数据核对读回的摘要。所选的 `chart.<format>` 文件、`chart.json` 和 `receipt.json` 一次性发布到同一目录。回执记录输出哈希和字节数。发布前失败时目标目录不会出现。发布或清理状态不明时，工具会提示检查。

在 Linux 上，发布保护会保持输出父目录的文件描述符打开，直至完成提交检查。事务结算或发布保护初始化失败时，关闭这些描述符。

#### 读取工作区产物中的观测值

在 Linux 上，可用 `source` 代替内联 `chart` 来读取 UTF-8 CSV、JSON 或 GeoJSON。指定图表 `type`、工作区相对 `path`，以及已知的小写 `sha256`。工具接受至多 8 MiB 的普通文件，拒绝路径穿越、任一路径组件的符号链接和硬链接。工具计算原始字节的 SHA-256，并在 `chart.json` 和回执的 `sourceArtifact` 中记录相对路径、摘要和字节数。

对于 JSON 或 GeoJSON，`selector` 按顺序指定确切的键名和从零开始的数组索引，以选中图表数据对象、对象行表或 GeoJSON `FeatureCollection`。`FeatureCollection` 按要素顺序读取，每个要素的 `properties` 对象对应一行。CSV 使用逗号分隔、支持引号字段且最多 256 列。通过 `fields` 将标准图表字段映射到对象中的键或 CSV 表头。未映射的字段沿用标准名称。行表使用以下列。

| 图表类型 | 行表列名 |
| --- | --- |
| `line` | `x`、`y`，可选 `series` |
| `bar` | `category`、`value`，可选 `series`。每个序列中的每个类别对应一行。 |
| `scatter` | `x`、`y`，可选 `group` |
| `density_scatter` | `x`、`y` |
| `time_series` | `date`、`value`，可选 `series`、`lower` 和 `upper`、`climatology`。省略序列列时，按文件行序组成一个序列。 |
| `box_plot` | `group`、`value` |
| `error_distribution` | `residual` |
| `feature_importance` | `name`、`importance`，可选 `std` 或同时提供 `ci_low` 和 `ci_high` |
| `pdp` | `grid_values`、`average`，可选 `std` 和 `rug_values`。使用图表数据结构的 JSON 提供 ICE 曲线。 |

`source.options` 可设置该图表适用的 `method`、`top_k`、`signed`、`jitter` 和 `showMean`。时间序列表的 `trend` 会应用于每个序列。各时间序列保留原始行序。文件桥接沿用原始数据的单位和符号约定。

```json
{"source":{"type":"density_scatter","path":"runs/upstream/residuals.json","selector":["records"],"fields":{"x":"measured","y":"predicted"}},"title":"Upstream observations","xLabel":"X","yLabel":"Y","formats":["svg"],"output":"runs/upstream-validation","memoryTierGiB":1}
```

<a id="dev-note"></a>
## 开发备注

统计图请求类型定义在 `src/chart-contract.ts`。`src/chart-source.ts` 将上游结果转换成同一数据结构。`src/chart-worker.py` 生成图形和摘要，`src/chart-runner.ts` 负责暂存执行及文件与元数据核验。

<a id="model-experience"></a>
## 模型体验

### Area classification legend

#### 模型可见内容

`map.statistics.area_legend` returns the selected field, rational thresholds, per-class counts and area sums, and references to the join table and receipt.

#### 令牌影响

One declaration and the selected legend bins enter the context. 各地区对应的行保存在 TSV 中。通用工具增加一个声明，返回各类计数、频率和文件引用。

#### KV 缓存影响

Each invocation appends its result to the Session history. Enabling the bundle changes the tool declarations.

### 统计图

#### 模型可见内容

`map.statistics.chart` 返回图表类型、样本数或统计指标、已核验的文件引用和回执路径。文件输入还会返回已核验的来源信息。

#### 令牌影响

上下文包含一项工具声明和简短回执。图表文件与文件中的观测值保留在工作区，内联观测值随工具调用传递。

#### KV 缓存影响

工具结果写入会话历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 人口普查工具对指定年份公布的属性分组。通用工具读取 GeoJSON 属性或数字序列。几何计算和科学解释需要单独验证。
- 图表使用已计算的数值。特征重要性、部分依赖和 ICE 的估计在上游分析中完成。
