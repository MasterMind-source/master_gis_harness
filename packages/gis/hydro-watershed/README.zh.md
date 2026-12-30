---
description: "工作台组件 @deepseek-ai/dsh-gis-hydro-watershed 的部署与使用说明。"
kind: package-bundle
---

# GIS 流域提取

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-hydro-watershed 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

只有流向数据包模式使用 `output_dir`。DEM 组合模式要求 `composite.output` 指定新文件，例如 `runs/basin.tif`。混用两种输出参数会返回 `INVALID_REQUEST`。

一键筛查只传 `composite`。在 `inputs` 中提供单个米制 DEM，在 `output` 中指定新 `.tif`，在 `options` 中设置从零起算的出口 `row`、`column` 和静水位 `waterLevelM`。四个波段依次保存从正东顺时针编码的 D8 流向、含自身的汇流像元数、流域掩膜和出口连通水深（米）。平坦处和洼地停止汇流。卡片显示边界接触与淹没面积，模型不模拟动态洪水演进。

`hydro.watershed` 只消费 `gis-hydro-terrainflow` 生成的 `hydro-flow-bundle/1`，读取其中的 D8 流向和汇流 GeoTIFF，不重新处理 DEM 或重算流向。出口坐标必须是流向清单中的米制投影坐标，CRS 必须等价，工具不自动重投影。

吸附候选是最大距离内的有效像元中心，按欧氏距离最小优先，等距时按行号再列号升序。收据记录请求坐标、吸附坐标、行列号、欧氏吸附距离和搜索半径。坐标越界、CRS 或网格不一致、没有候选、清单成员被篡改或 D8 编码不受支持都会拒绝。

输出目录包含 `watershed.gpkg`、`basin-mask.tif`、`qc.json`、`provenance.json` 和 `manifest.json`。GeoPackage 包含 `basin` 面、带吸附信息的 `outlet` 点和每条盆内 D8 连接一条记录的 `network` 线。离开流域或终点的下游编号为 null，清单中显式记录 `network_threshold_cells: 1`。

流域掩膜中 1 表示所选出口的上游域，0 表示有效域外部，255 表示输入 NoData。面面积会与流域像元数乘像元面积核对。DEM 边界导致的上游截断写入 QC 和来源信息。成果是限定于当前 DEM 范围的工程分析输出，不构成水文真值认证。

使用与网格同投影的出口。NumPy 与 GDAL 校验生产者版本 1.0.0 或 1.1.0、PySheds 0.5 来源及全图递推关系，无需加载生产插件。上限为 262,144 像元，输出预算最高 128 MiB，单文件输入预算单独配置。全连接线转成河网前须明确汇水面积阈值。

<a id="dev-note"></a>
## 开发备注

`gis.receipt.v2` 卡片根据所选流域的 `qc.boundaryTruncated` 读回值显示 `selectedBasinTruncated`。即使源流向网格的其他位置存在标记，所选流域的 false 值仍会明确显示。

## 工作流执行

原生流域工作进程申请一个 CPU 线程。适配器在提交流域数据包之前，依据暂存成果的回读验证绑定摘要的 `gis.receipt.v2` 事实。

<a id="model-experience"></a>
## 模型体验

### `hydro.watershed` 回执

#### 模型看到的内容

`hydro.watershed` 成功时返回吸附后的出口、流域统计、成果引用和面积核验结果。

#### Token 影响

启用工具会加入固定参数说明。每次调用追加 JSON 回执或错误，栅格像元保留在工作区。

#### KV Cache 影响

工具列表不变时可复用请求前缀。路径、哈希和检查结果只影响追加内容，停用工具会改变前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
