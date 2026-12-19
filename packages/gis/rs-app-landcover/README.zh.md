---
description: "统一 ESA WorldCover 2021 窗口分类并统计图示面积。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-landcover

[English](README.md) | 中文

## 概述

统一 ESA WorldCover 2021 窗口分类并统计图示面积。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置将受支持的 WorldCover 源类别编码映射到专题图例。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Enable the optional Linux x86-64 bundle in a writable DSH Session. Deploy with its absolute `workspaceRoot` and one or more `inputs` entries binding a `declaration` and `raster` to exact `assets/` paths and SHA-256 hashes. The declaration uses `gis-harness/worldcover-input@1.0` with `product` set to `ESA_WORLDCOVER_2021_V200`, the `tile` identifier, `source`, `license` of `CC-BY-4.0`, `attribution`, and a matching `raster` path and SHA-256. Use the published `ESA_WorldCover_10m_2021_v200_<tile>_Map.tif` naming and product metadata.

Call `landcover.worldcover.harmonize` with `input`, zero-based `column` and `row`, pixel `width` and `height` up to 2,048, and an unused `runs/<name>` output. The worker reads the native EPSG:4326 pixel window from a 36,000 × 36,000 tile without resampling. It requires a single unscaled Byte band and NoData 0. Mixed NoData is preserved. An empty classified window, any unknown source class, a shifted grid, or mismatched product identity produces an error.

The versioned legend groups tree cover, shrubland, and mangroves as woody cover (1), and grassland with moss and lichen as grass, moss, and lichen (2). Target codes 3–8 retain cropland, built-up, bare or sparse vegetation, snow and ice, permanent water, and herbaceous wetland respectively. The summary and receipt keep the original code counts and mapped areas, including NoData. `mergedPixels` counts input pixels entering classes with multiple source codes. The output GeoTIFF includes the legend and source attribution.

Areas are in square metres on the WGS84 ellipsoid between source pixel meridians and parallels. The worker uses the row latitude and exact source longitude spacing. The receipt records area and count conservation, the native grid, input and output hashes, and the actual backend. The pinned Fedora runtime uses Bubblewrap, GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5. Files up to 128 MiB are processed locally without network access.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### WorldCover class harmonization

#### 模型可见内容

`landcover.worldcover.harmonize` returns source and target class statistics, coordinates, and paths to the harmonized GeoTIFF and receipt.

#### 令牌影响

One fixed tool declaration and a bounded class summary cover any supported window size.

#### KV 缓存影响

The native tool arguments and class summary enter Session history. Full-resolution pixels stay in the local raster.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅统计所选窗口的地图标签，不含样本校正。
