---
description: "工作台组件 @deepseek-ai/dsh-gis-hydro-terrainflow 的部署与使用说明。"
kind: package-bundle
---

# GIS 水文流向与汇流

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-hydro-terrainflow 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

调用 `hydro.terrainflow` 时传入工作区内的米制单波段 DEM GeoTIFF、`vertical_unit_to_metre: 1` 和新输出目录 `output_dir`。输入网格采用米制投影、正北朝向和方形像元。GeoTIFF 坐标系键须声明 EPSG 定义，或与唯一的 EPSG 定义完全匹配。Linux 环境使用 GDAL、PySheds 0.5、NumPy 2.3.5 和 libseccomp，上限为 262,144 个像元。工作进程在加载 PySheds 前禁用 Numba 即时编译。

| 文件 | 取值 |
|---|---|
| `direction.tif` | D8 从北顺时针编码为 64、128、1、2、4、8、16、32。流向 0 表示有效域边界的终点，255 为 NoData。 |
| `accumulation.tif` | 汇流以像元为单位并包含当前像元，汇流 0 为 NoData。 |
| `boundary-flags.tif` | 边界标志 1 表示终点，2 表示该像元或任一上游贡献像元接触栅格边缘或 NoData，3 同时满足两项，255 为 NoData。 |
| `manifest.json` | 原始 DEM 和各文件哈希、网格、流向与高程处理参数、后端版本及质量检查。 |

后端在私有副本上填洼并按宿主配置的 `flatEpsilonMetres` 增量疏导平地（范围 0.00000001 至 0.00001 米，默认 0.00001 米，清单记录实际值），保留原始高程和缺测区。全平 DEM 或预处理后仍无有效出流的内部像元会触发拒绝。每次成功输出五张 GeoTIFF 及一份包含源文件和成果哈希的清单。

filled.tif 为填洼结果，conditioned.tif 为疏导平地后的流向依据，均为双精度米制高程，缺测标为 NaN。整域一次计算，建议输出预算 64 MiB，单独配置输入字节数。PySheds 缺失或版本不符时拒绝运行。

<a id="dev-note"></a>
## 开发备注

`gis.receipt.v2` 卡片将 `potentiallyTruncatedCells` 分为网格最外圈的 `edgeCells` 和其余位置的 `interiorCells`。两项均按读回标志的掩码值 2 统计，排除 NoData。上游接触边界也会使内部像元被标记。

## 工作流执行

地形工作进程申请一个 CPU 线程。适配器在提交流向数据包之前，依据暂存成果的回读验证绑定摘要的 `gis.receipt.v2` 事实。

<a id="model-experience"></a>
## 模型体验

### `hydro.terrainflow` 回执

#### 模型看到的内容

`hydro.terrainflow` 成功时返回清单、文件引用、哈希和流向检查结果。

#### Token 影响

启用工具会加入固定参数说明。每次调用追加 JSON 回执或错误，栅格像元保留在工作区。

#### KV Cache 影响

工具列表不变时可复用请求前缀。路径、哈希和检查结果只影响追加内容，停用工具会改变前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
