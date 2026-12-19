---
description: "将合格的 OPERA RTC 伽马零功率换算为分贝。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-sar

[English](README.md) | 中文

## 概述

将合格的 OPERA RTC 伽马零功率换算为分贝。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle for a writable Session workspace. Each deployment `inputs` entry approves the `declaration`, `power`, and `mask` files by their `assets/` paths and SHA-256 hashes. Use a `gis-harness/opera-rtc-power-input@1.0` declaration with the file references, a zero-based `window` containing `column`, `row`, `width`, and `height`, and the `product`, lower-case `burst`, `acquired` UTC timestamp, `source`, and `license`. Give `product_family` as `OPERA_RTC_S1_V1_0`, `unit` as `1`, and `mask_encoding` as `OPERA_RTC_MASK_V1`. The default profile expects `Sentinel-1A`, `VV` and `GAMMA0_LINEAR_POWER`.

The power and per-burst mask must be self-contained classic GeoTIFFs on identical north-up, projected 30-metre pixel-area grids. Their embedded OPERA version, platform, burst and zero-Doppler start time must match the declaration. The power band is unscaled Float32 with the OPERA description for the selected polarization. Its NoData can be absent, NaN, or finite and nonpositive. The mask is Byte with NoData 255 and the OPERA mask description. Allowed mask values are 0 for clean coverage, 1 for shadow, 2 for layover, 3 for both, and 255 for fill.

Call `raster.sar.gamma0_to_db` with the approved declaration path as `input` and an unused `output` under `runs/`. Only mask value 0 with finite, positive and unmasked power becomes `10*log10(power)` in a Float32 dB GeoTIFF. Other pixels become NaN NoData. Counts are exclusive. The four nonzero mask categories take precedence, followed by missing or invalid power, then finite nonpositive power. The output retains the source CRS, native resolution and window origin. The `gis-harness/opera-rtc-db-receipt@1.0` receipt binds the input and output hashes, parameters, counts, dB range and readback.

Use Fedora 43 x86_64 with the pinned GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime and Bubblewrap. Limits are 24 MiB per input TIFF, 8,192 source pixels per axis, 33,554,432 source pixels, and 2,048 pixels per output axis. Invalid grids, exhausted budgets and windows with no valid power fail before publication. `CANCELLED` confirms worker exit before publication. `OUTPUT_COMMITTED` supplies the receipt if publication wins cancellation. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

配置选择平台、极化方式、后向散射归一化约定及可选入射角范围，并按栅格元数据校验角度。斑点滤波半径为正时，先在请求窗口内对有效邻域的线性功率求均值，再转换为分贝。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### OPERA gamma-zero decibels

#### 模型可见内容

`raster.sar.gamma0_to_db` returns source identity, pixel counts, dB range, grid metadata, and artifact references.

#### 令牌影响

Registration adds one fixed tool declaration. Each result is a bounded summary. Pixel values stay in the GeoTIFF.

#### KV 缓存影响

The summary appends to Session history. The isolated worker processes files locally.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 输入应已完成辐射定标与地形校正。
