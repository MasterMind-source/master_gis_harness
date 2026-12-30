---
description: "计算两期 NDVI 的有符号差值并按阈值分类。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-change

[English](README.md) | 中文

## 概述

计算两期 NDVI 的有符号差值并按阈值分类。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

光谱转移分析只传 `composite`。在 `inputs` 中依次提供已批准的前后期红光与近红外双波段 GeoTIFF、前期网格掩膜和声明 `{"red":1,"nir":2,"resampling":"nearest"}`。将 `options.threshold` 设为 [-1, 1] 内的单个数值，并指定新 `runs/*.tif` 输出路径 `output`。四个波段依次保存前期网格上的两期 NDVI、有符号差值与转移编码（前期高值标志的两倍加后期高值标志）。等于阈值归高值。卡片按矩阵单元及行列合计显示投影面积，单位为平方米和公顷。

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle with a writable Session workspace. Each configured pair approves two single-band NDVI GeoTIFFs, a Byte comparison mask, and a `gis-harness/two-date-ndvi-input@1.0` JSON declaration by workspace-relative path and SHA-256. Raster paths can be under `assets/`, `data/` or `runs/`. Declarations live under `assets/` or `data/`. The declaration binds both dates, asset hashes, the NDVI definition and source, and mask source history.

Call `raster.change_detect` with `before`, `after`, `mask`, `negative_threshold`, `positive_threshold`, and a new `output` directory under `runs/`. Supply a negative and positive threshold within [-2, 2]. Use physical NDVI Float32 with unit `1` and identity scaling, and mask values 1 for include, 0 for exclude, and 255 for unknown. The three classic GeoTIFFs must share a north-up projected metre grid, dimensions and pixel registration. Limits are 2048 pixels per axis and 24 MiB per input raster.

`delta.tif` stores after minus before as Float32. Only mask state 1 with two valid NDVI observations contributes. Other cells contain NaN. `change-class.tif` uses code 1 below the lower threshold, 2 from the lower threshold inclusive to the upper threshold exclusive, and 3 at or above the upper threshold. Thresholds compare against the stored Float32 difference. Code 0 is excluded or invalid, and code 255 preserves unknown mask state. Counts distinguish the reasons for exclusion. The receipt records projected grid area, exact inputs, results, threshold rules and their verification status.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. A grid mismatch, unknown mask code, or empty comparison domain fails before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

原生结果和回执记录从重新打开的差值栅格读取的有效像元数及数值范围。分类栅格使用同一有效像元域进行核对。工具结果和回执中的 `gis.receipt.v2` 核验值绑定主要产物的 SHA-256。

`before`、`after` 和 `mask`接受工作区相对路径、完整的 `gis_format_decode` 回执或精简的 GeoTIFF 引用。精简引用包含 `artifact_kind: "geotiff"`，并直接提供一组 `path` 和 `sha256`，也可将这组字段放在 `files[0]`。配方在读取前校验文件哈希，并在 `decodedSources` 中记录已核验的引用和解码元数据。现有数据授权和科学输入要求继续适用。部署配置可将沙箱的 `memoryTierGiB` 设为 1、2 或 4，并将 `stagingBytes` 设为正整数。

执行自定义变化检测时，调用 `gis_extension_run_operator` 并设置 `capability_tag: "rs.change"`，以选择唯一匹配的已批准算子。如果已选定该标签下获批的 `extension_id`，则省略 `capability_tag`。通过 `snapshot_id` 固定版本，在 `inputs` 中将别名映射到解码产物路径，在 `params` 中传入算法参数。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Two-date NDVI differences

#### 模型可见内容

`raster.change_detect` returns threshold class counts, the valid comparison domain, signed extrema, and references to the rasters and receipt.

#### 令牌影响

Registration adds a fixed tool declaration. The summary is bounded. Pixel arrays stay in the GeoTIFFs.

#### KV 缓存影响

Tool results append to Session history. The isolated worker processes local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅使用调用方指定的两个阈值划分三类。
