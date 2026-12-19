---
description: "统计 NEON 冠层高度模型并按阈值输出掩膜。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-forestry

[English](README.md) | 中文

## 概述

统计 NEON 冠层高度模型并按阈值输出掩膜。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

使用 `minThresholdCm` 和 `maxThresholdCm` 限定调用时填写的冠层高度阈值。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each entry binds a declaration and its TIFF by `assets/` path and SHA-256. The `gis-harness/neon-chm-input@1.0` declaration records NEON product `DP3.30015.001`, domain, site, campaign, year, northern WGS84 UTM EPSG code, and the tile's lower-left easting and northing. It also records source, attribution, license, height unit `metre`, height reference `ABOVE_LOCAL_GROUND`, and the matching raster path and hash. Use NEON's `NEON_<domain>_<site>_DP3_<easting>_<northing>_CHM.tif` naming.

Call `forestry.neon.canopy_structure` with the declaration `input`, zero-based source `column` and `row`, native pixel `width` and `height`, inclusive `thresholdCm` from 200 to 10,000, and a new `runs/<name>` output. This variant accepts 1,000 × 1,000 tiles on a north-up 1 metre WGS84 UTM north grid with one unscaled Float64 band, NoData −9999, and finite valid heights between 0 and 150 metres. There is no resampling. Zero is a valid height and an all-NoData window fails before publication.

The results give the below-threshold and at-or-above counts, NoData count, fraction of valid heights at or above the threshold, and minimum, mean, maximum, and nearest-rank P50 and P95 over all valid heights. The output `canopy-mask.tif` uses 0 below threshold, 1 at or above threshold, and 255 for source NoData. The versioned receipt records source history, original window, hashes, and readback. The worker runs without network access with CPython 3.14, GDAL 3.11.5, PROJ 9.6.2, and NumPy 2.3.5. The input limit for classic GeoTIFF or BigTIFF is 16 MiB.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Canopy-height structure

#### 模型可见内容

`forestry.neon.canopy_structure` returns bounded height statistics, threshold counts, valid pixel fractions, and paths to the mask and receipt.

#### 令牌影响

One declaration and a fixed-size summary cover any supported pixel window.

#### KV 缓存影响

The arguments and summary enter Session history. Source height samples and the derived mask remain in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 阈值占比只反映高度栅格，不能替代林分调查。
