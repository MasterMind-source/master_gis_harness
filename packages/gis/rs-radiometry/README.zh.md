---
description: "解码 Landsat 8 Collection 2 地表反射率窗口。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-radiometry

[English](README.md) | 中文

## 概述

解码 Landsat 8 Collection 2 地表反射率窗口。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x86-64 bundle to register `raster.radiometry.decode_surface_reflectance`. Configure a canonical Session workspace and authorized dataset entries. Each entry binds an original USGS MTL JSON, its B4 or B5 single-band GeoTIFF and an exact zero-based pixel window. Each input path is relative to `assets/` and carries a SHA-256 digest. Call the tool with a registered `dataset_ref` and unused `output_name` under a writable Session `runs/` directory.

The recipe supports Landsat 8 OLI/TIRS Collection 2 L2SP and L2SR with a 30 metre north-up WGS 84 northern UTM grid. The pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 backend cross-checks source dimensions, CRS, pixel-centre metadata and band identity. It computes dimensionless surface reflectance as `DN × 0.0000275 − 0.2` for nonzero UInt16 values. Zero fill becomes NaN NoData. Nonzero encoded values outside the nominal [0, 1] interval are preserved and counted. The window keeps the original pixel registration and native resolution.

The Host publishes `reflectance.tif`, `summary.json` and `receipt.json` together after readback and source revalidation. The GeoTIFF stores physical Float32 values with unit `1`. The receipt includes the two approved inputs, source and output grids, fill and range counts, backend build, validation status and output SHA-256 digests. Install the pinned system backend in the Fedora 43 Linux profile. The worker uses an isolated namespace and local files.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

配置声明可用波段及 MTL 增益和偏移量。反射率模式解码二级地表反射率。辐亮度模式要求一级 MTL 提供辐亮度系数和太阳高度角，使用配置中的辐照度和日地距离，并输出大气层顶反射率。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Landsat surface reflectance decoding

#### 模型可见内容

`raster.radiometry.decode_surface_reflectance` receives a registered band window and an output name. It returns the product, scale and offset, native grid, fill and out-of-range counts, output value range and artifact references.

#### 令牌影响

Registration adds a fixed declaration. Each call returns a bounded summary. Raster pixels stay in the GeoTIFF.

#### KV 缓存影响

Tool results append to Session history. The local decoder does not request model input.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 输入必须是已有地表反射率产品，不进行大气校正。
