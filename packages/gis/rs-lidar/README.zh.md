---
description: "提取一个 GEDI L1B 接收波形及其端点元数据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-lidar

[English](README.md) | 中文

## 概述

提取一个 GEDI L1B 接收波形及其端点元数据。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`lidar.gedi.rx_waveform` extracts one receive waveform from a deployment-approved GEDI01_B HDF5 file (VersionID 01, PGE 003). Enable the optional Cordis patch in a writable native DSH Session and supply its absolute `workspaceRoot` and `inputs`. Each input binds a declaration and its waveform file to `{path, sha256}` entries. No GIS plugin is required.

Declare `schema_id: gis-harness/gedi-rx-input@1.0`, `product: GEDI01_B`, the original granule stem, source history `source` and `license`, boolean `subset`, and waveform `{path, sha256}`. Paths start at `assets/`. The waveform basename is the granule plus `.h5` or `_sub.h5` for a subset. The HDF5 metadata must name the same original granule. Call with `input` (declaration path), `beam`, `shotNumber` (decimal string), and `output` (unused `runs/<name>`).

The run contains `waveform.csv`, `summary.json`, and `receipt.json`. The CSV contains zero-based bin indices and binary32 ADC counts represented as decimal text. The receipt records the one-based start within the supplied HDF5 vector, source quality flags, relative GPS time and its master epoch, source and output hashes, and the first and last bin coordinates as longitude, latitude, and WGS84 ellipsoidal height. Tied peaks use the first bin. Stale or degraded shots, invalid ranges, ambiguous shot IDs, and mismatched geolocation IDs are rejected. No range conversion, intermediate-bin geolocation, ground elevation, biomass, or science accuracy assessment is performed.

The pinned Linux x86-64 worker uses Bubblewrap namespaces, CPython 3.14, GDAL 3.11.5 with the HDF5 multidimensional driver, HDF5 1.14.6, PROJ 9.6.2, and NumPy 2.3.5. It receives a read-only copy of the approved HDF5 file and has no network. The initial limits are 64 MiB per HDF5 file, 1,000,000 shots per beam, 16,000,000 stored receive bins, and 4,096 bins per output.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

配置提供回波和退化类别代码、波形样本数与幅值限制、端点高度范围和最小垂直跨度。显式选择配置时，报告记录已批准 GEDI 波形的垂直跨度和较低端点高度。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### GEDI receive waveform

#### 模型可见内容

`lidar.gedi.rx_waveform` returns source endpoints, sample statistics, quality flags, and links to the CSV and the versioned receipt.

#### 令牌影响

One fixed tool declaration and a bounded summary keep token use independent of the number of waveform samples.

#### KV 缓存影响

Tool arguments and the summary enter Session history. The worker reads the HDF5 and stores the sample values in the local CSV.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 未覆盖其他产品版本、超限粒度文件或批量提取。 Other GEDI releases, large granules above the file limit, and bulk extraction require separate qualification. Science status remains `UNVERIFIED`.
