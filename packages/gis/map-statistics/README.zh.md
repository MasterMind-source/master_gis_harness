---
description: "对数值观测值进行分级并生成专题地图图例，支持固定版本的美国人口普查局州级地名录。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-statistics

[English](README.md) | 中文

## 概述

对数值观测值进行分级并生成专题地图图例，支持固定版本的美国人口普查局州级地名录。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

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

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Area classification legend

#### 模型可见内容

`map.statistics.area_legend` returns the selected field, rational thresholds, per-class counts and area sums, and references to the join table and receipt.

#### 令牌影响

One declaration and the selected legend bins enter the context. 各地区对应的行保存在 TSV 中。通用工具增加一个声明，返回各类计数、频率和文件引用。

#### KV 缓存影响

Each invocation appends its result to the Session history. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 人口普查工具对指定年份公布的属性分组。通用工具读取 GeoJSON 属性或数字序列。几何计算和科学解释需要单独验证。
