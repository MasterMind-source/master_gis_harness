---
description: "按指定 NDVI 阈值生成探索性植被掩膜。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-vegetation

[English](README.md) | 中文

## 概述

按指定 NDVI 阈值生成探索性植被掩膜。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

使用 `minThreshold` 和 `maxThreshold` 限定调用时填写的 NDVI 阈值。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Enable the optional Linux x64 bundle and configure a writable Session workspace. Each `inputs` item approves a `declaration`, `ndvi` and `quality` file by `assets/` path and SHA-256. Use a `gis-harness/vegetation-proxy-input@1.0` declaration with physical NDVI (`quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`), a whole-second UTC `acquired` timestamp, sensor, product, source, license, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Bind the NDVI file in `ndvi` and the QA file in `quality.raster` with `quality.source` and `quality.encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`.

Call `raster.forest_mask` with the approved declaration path in `input`, an explicit `threshold` in [-1, 1], its `threshold_basis` and a new `output` under `runs/`. Use self-contained single-band classic GeoTIFFs on the same north-up projected metre grid, with identical dimensions, affine transform and pixel registration. Provide physical Float32 NDVI with band unit `1` and identity scaling, and Byte QA values 0 excluded, 1 include, and 255 unknown. Bounds are 2,048 pixels per axis, 1,048,576 pixels in total and 12 MiB per raster.

Only QA 1 with finite, unmasked, non-NoData NDVI contributes. `forest-mask.tif` stores Byte 1 when the stored Float32 value is at or above the threshold, 0 when below it, and 255 NoData for unassessed cells. The summary accounts separately for excluded QA, unknown QA and invalid NDVI. `fractionOfEvaluated` divides threshold hits by eligible pixels. `receipt.json` uses `gis-harness/vegetation-proxy-receipt@1.0` and records the declaration, parameters, hashes, and readback.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approvals, grid or mask mismatches, and an empty eligible domain fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Vegetation threshold proxy

#### 模型可见内容

`raster.forest_mask` returns threshold counts, reasons for unassessed cells, and links to the mask and receipt. `scienceStatus` is `EXPLORATORY_ONLY`.

#### 令牌影响

Registration adds one fixed tool declaration and results contain a bounded summary. Pixels stay in the GeoTIFF.

#### KV 缓存影响

The summary appends to Session history. Raster data stays in the isolated operation.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 该掩膜尚未经过外业验证，也不区分森林类型。
