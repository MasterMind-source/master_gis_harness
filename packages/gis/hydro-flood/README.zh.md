---
description: "工作台组件 @deepseek-ai/dsh-gis-hydro-flood 的部署与使用说明。"
kind: package-bundle
---

# GIS 静态水位连通情景

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-hydro-flood 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`hydro.flood_scenario` 调用固定版本的 GRASS GIS `r.lake`，在米制 DEM 上执行静态水位连通情景。种子必须是有效像元中心，采用八邻接，保留 DEM 有效掩膜，输出湿区掩膜、相对地形水深、清单和 QC。

成果描述的是给定静态水位下的地形连通区，显式记录垂直基准、NoData、边界截断和数值限制。它不模拟降雨径流、流量、流速、历时、洪水概率或水动力过程。

原生工具失败时，DSH 工具结果保留原始拒绝码。GIS 工作台据此引导修正输入，或暂停后续工作并等待复核。

使用正北向、方形像元的米制投影网格，最多 16,777,216 个像元。地形配置允许输入和合计输出各 128 MiB，工作进程内存为 2 GiB，每次调用限时 180 秒。使用直接以米存储的高程，并声明与内嵌元数据一致的垂直基准（如文件包含该元数据）。Worker 逐像元回读栅格，核对独立计算的八邻域连通域和水位减高程得到的水深。`gis.receipt.v2` 核验事实绑定到相对水深 GeoTIFF 的 SHA-256。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `hydro.flood_scenario` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
