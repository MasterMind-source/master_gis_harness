---
description: "在原始网格上合并 SoilGrids 三层有机碳浓度。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-soil

[English](README.md) | 中文

## 概述

在原始网格上合并 SoilGrids 三层有机碳浓度。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置指定完整覆盖 0–30 cm 的三层连续深度及其厚度权重。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and an `inputs` list. Each approval binds a declaration and its three ordered layer files to exact `assets/` paths and SHA-256 hashes. The declaration uses `gis-harness/soilgrids-soc-input@1.0`, with product `SOILGRIDS250M_2_0_0`, property `soc`, statistic `mean`, inputUnit `dg/kg`, license `CC-BY-4.0`, attribution, official tile identifier, grid origin and dimensions, and each layer's depth, source, path and hash. The approved path for each tile ends in its own `soc_<depth>cm_mean/<tile>.tif` directory and filename.

Call `soil.soilgrids.soc_depth_mean` with the declaration `input`, zero-based `column` and `row`, pixel `width` and `height` up to 450, and an unused `runs/<name>` output. The variant reads one signed Int16 mean band from each of the 0–5, 5–15 and 15–30 cm layers. All three must match the declared north-up native SoilGrids grid and CRS, with 250 metre pixels and NoData −32768. The worker preserves the source WKT and performs no resampling. Each approved layer file is limited to 4 MiB.

The estimator weights layer predictions by thickness in the ratio 5:10:15, converts dg/kg to g/kg, and writes the result as Float32. An incomplete pixel becomes output NoData −9999. Coverage counts record how many pixels have zero, one, two or three valid layers, in that order. The versioned receipt records the input and output hashes, grid, method, and readback. The pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 worker runs locally without network access.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Depth-weighted soil organic carbon

#### 模型可见内容

`soil.soilgrids.soc_depth_mean` returns the modeled concentration range and mean, depth support counts and paths to the derived raster and receipt.

#### 令牌影响

One tool declaration and a fixed summary cover any accepted pixel window.

#### KV 缓存影响

The arguments and summary enter Session history. Layer samples and the derived raster remain in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 输出为按厚度加权的模型浓度，不能作为碳储量。
