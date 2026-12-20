---
description: "汇总带掩膜的 NDVI 序列，按实际 UTC 时间间隔拟合线性斜率。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-time-series

[English](README.md) | 中文

## 概述

汇总带掩膜的 NDVI 序列，按实际 UTC 时间间隔拟合线性斜率。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

The optional Linux x64 bundle registers one tool, `raster.time_series.summarize`. Configure a writable Session workspace and approve each `series` entry with a `declaration` and its exact `rasters` set. Approvals bind workspace-relative paths and SHA-256 digests. Rasters can be under `assets/` or `runs/`. Declarations live under `assets/`.

Use `gis-harness/ndvi-series-input@1.0` JSON with `quantity: NDVI`, `unit: "1"`, `encoding: PHYSICAL_VALUES`, `mask_encoding: 1_INCLUDE_0_EXCLUDE_255_UNKNOWN`, `ndvi_method`, and `alignmentStatus: UNVERIFIED`. Each of the 3–8 `epochs` gives a unique whole-second UTC `acquired` timestamp, `source`, `license`, `mask_source` and `ndvi` and `mask` file references. The tool sorts the epochs chronologically.

Supply the approved `series_ref`, a `min_observations` from 3 through the number of dates and a new `output` under `runs/`. Use one-band classic GeoTIFFs on the same north-up projected metre grid and pixel registration. NDVI uses Float32 physical values in [-1, 1], identity scaling and band unit `1`. Byte masks use 1 for include, 0 for exclude and 255 for unknown. Only finite, unmasked, non-NoData NDVI with quality 1 contributes. Limits are 2048 pixels per axis, 1,048,576 pixels and 12 MiB per input raster.

The result includes Byte `count.tif` with valid zero, Float32 `median.tif` and Float32 `slope.tif` in NDVI/year. Median and slope use NaN below the requested observation minimum. Ordinary least squares fits an intercept using UTC seconds scaled by 31,556,952 seconds per year. `receipt.json` uses `gis-harness/ndvi-series-receipt@1.0` and records input and output hashes, observation accounting and readback status.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Invalid approvals, grids or masks fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry. `OUTPUT_COMMITTED` identifies the receipt when cancellation follows publication.

工作进程在拟合前检查经过秒数是否严格递增，并在发布前核对回读的观测次数直方图与有效斜率及中位数的覆盖范围。工具结果和回执中的 `gis.receipt.v2` 核验值绑定主要产物的 SHA-256。

<a id="dev-note"></a>
每个观测期声明中的 `ndvi` 和 `mask` 字段接受工作区相对路径、完整的 `gis_format_decode` 回执或精简的 GeoTIFF 引用。精简引用包含 `artifact_kind: "geotiff"`，并直接提供一组 `path` 和 `sha256`，也可将这组字段放在 `files[0]`。配方在读取前校验文件哈希，并在 `decodedSources` 中记录已核验的引用和解码元数据。现有数据授权和科学输入要求继续适用。部署配置可将沙箱的 `memoryTierGiB` 设为 1、2 或 4，并将 `stagingBytes` 设为正整数。

执行Sen 斜率或 Mann–Kendall 趋势检验时，调用 `gis_extension_run_operator` 并设置 `capability_tag: "rs.time_series"`，以选择唯一匹配的已批准算子。如果已选定该标签下获批的 `extension_id`，则省略 `capability_tag`。通过 `snapshot_id` 固定版本，在 `inputs` 中将别名映射到解码产物路径，在 `params` 中传入算法参数。

## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Masked NDVI series

#### 模型可见内容

`raster.time_series.summarize` returns sorted UTC times, valid observation counts, fit coverage, signed slope extrema and references to GeoTIFFs and a receipt.

#### 令牌影响

Registration adds one declaration. The result grows with the number of dates up to the eight-date limit. Pixel arrays stay in files.

#### KV 缓存影响

The tool result appends to Session history. Raster values stay in the isolated local worker.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 未验证影像对齐、季节趋势或物候解释。
