---
description: "解码 Landsat 地表温度与经质量筛选的不确定度。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-thermal

[English](README.md) | 中文

## 概述

解码 Landsat 地表温度与经质量筛选的不确定度。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle in a writable DSH Session workspace. Each deployment `inputs` entry approves the `declaration`, `temperature`, `uncertainty`, `quality` and `metadata` files by `assets/` path and SHA-256. Use a `gis-harness/landsat-temperature-input@1.0` declaration with `product_family` equal to `LANDSAT_8_C2_L2SP`, `source`, `license`, file references for the original `ST_B10`, `ST_QA`, `QA_PIXEL` and MTL JSON, and an approved zero-based pixel `window` with `column`, `row`, `width`, and `height`.

Source rasters are single-band classic GeoTIFFs. They share the original north-up, WGS 84 northern UTM 30-metre pixel-point grid and match the original MTL dimensions, product identity and filenames. ST_B10 uses UInt16 with NoData 0, ST_QA uses Int16 with NoData −9999, and QA_PIXEL uses UInt16. The decoder checks the official temperature coefficients and the source grid before reading the approved window.

Call `raster.thermal.decode_surface_temperature` with the approved declaration as `input`, temperature `unit` of `K` or `C`, an inclusive `maxUncertaintyCentiK` from 0 to 32767, and an unused `output` under `runs/`. In order, the tool excludes QA_PIXEL fill, flags in bits 1–5, absence of the clear bit, temperature fill, missing or negative ST_QA, and ST_QA above the limit. QA_PIXEL water remains eligible. Valid temperatures use `DN * 0.00341802 + 149` kelvins. Celsius subtracts 273.15. The reported uncertainty always uses `ST_QA * 0.01` kelvins.

The tool publishes `temperature.tif` and `uncertainty.tif` as Float32 on the approved native-grid window with the same NaN mask. The `gis-harness/landsat-temperature-receipt@1.0` JSON records the original product and algorithm, units, formulas, counts, ranges, pixel window and verified hashes. The controlled Fedora 43 runtime uses GDAL 3.11.5, PROJ 9.6.2, CPython 3.14, NumPy 2.3.5 and Bubblewrap. Each input raster is limited to 128 MiB and the output window to 2,048 pixels per axis. An empty eligible window fails before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt when publication wins cancellation. Inspect the workspace after `OUTCOME_UNKNOWN`.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Surface temperature and uncertainty

#### 模型可见内容

`raster.thermal.decode_surface_temperature` returns the product, source algorithm, temperature and uncertainty ranges, exclusion counts and output paths.

#### 令牌影响

Registration adds one fixed declaration. Pixel arrays stay in GeoTIFFs and the summary is bounded.

#### KV 缓存影响

The bounded summary appends to Session history. The isolated backend reads and writes local rasters.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 使用 USGS 二级产品的估值和不确定度，不独立反演温度。
