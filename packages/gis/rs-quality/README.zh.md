---
description: "分别发布 GeoTIFF 数值有效性掩膜与已声明的质量掩膜。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-quality

[English](README.md) | 中文

## 概述

分别发布 GeoTIFF 数值有效性掩膜与已声明的质量掩膜。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle with a canonical writable Session workspace and an asset list. Each asset provides its path under `assets/`, `data/` or `runs/`, SHA-256, source, and license. Set `qaSource` to the approved label for a QA asset and omit it for a numeric input.

Call `raster.quality_mask` with `input`, a new `output` directory such as `runs/qa`, and one to eight distinct one-based `bands`. The optional `qaMask`, `qaEncoding`, and `qaSource` are supplied together. 从 `qaSource` 参数说明中复制与掩膜路径配对的准确标签，编码使用 `1_INCLUDE_0_EXCLUDE_255_UNKNOWN`。

The input format is self-contained classic GeoTIFF on a declared north-up projected metre grid. The QA asset is a same-grid single Byte band containing exactly 1 for include, 0 for exclude, and 255 for unknown. Its NoData is absent or 255. Input dimensions are bounded at 2048 pixels per axis, selected pixels at 8 Mi band-pixels, and each file at 48 MiB.

`numeric-valid.tif` contains one Byte band per requested input band in supplied order. Value 1 requires finite, non-NoData, unmasked samples. The receipt counts invalid causes once, in the order NoData, nonfinite, internal mask. `quality-state.tif` contains a separate Byte band with the declared QA values and NoData 255. Its values include 255 everywhere when QA is absent. Counts cover the complete quality grid and, for each source band, numeric validity and QA among numerically valid pixels. Each result includes `summary.json` and a versioned `receipt.json` with input and output identities.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. The namespace worker reads approved file snapshots. It verifies both GeoTIFFs before the host publishes the directory. Errors identify authorization, unsupported grids, invalid QA, or missing assets. On `CANCELLED` the worker stopped before publication. `OUTCOME_UNKNOWN` calls for workspace inspection before retry.

`input` 和 `qaMask`接受工作区相对路径、完整的 `gis_format_decode` 回执或精简的 GeoTIFF 引用。精简引用包含 `artifact_kind: "geotiff"`，并直接提供一组 `path` 和 `sha256`，也可将这组字段放在 `files[0]`。配方在读取前校验文件哈希，并在 `decodedSources` 中记录已核验的引用和解码元数据。现有数据授权和科学输入要求继续适用。部署配置可将沙箱的 `memoryTierGiB` 设为 1、2 或 4，并将 `stagingBytes` 设为正整数。

执行自定义 QA 算子时，调用 `gis_extension_run_operator` 并设置 `capability_tag: "rs.quality"`，以选择唯一匹配的已批准算子。如果已选定该标签下获批的 `extension_id`，则省略 `capability_tag`。通过 `snapshot_id` 固定版本，在 `inputs` 中将别名映射到解码产物路径，在 `params` 中传入算法参数。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

掩膜工作进程申请一个 CPU 线程。工具摘要记录每个已检查掩膜的路径、字节数和 SHA-256，供工作台收据使用。

<a id="model-experience"></a>
## 模型体验

### Numeric validity and declared quality

#### 模型可见内容

`raster.quality_mask` returns the grid, distinct finite and quality counts, quality evidence, and references to both masks and the receipt.

#### 令牌影响

Registration adds a fixed tool declaration. Results grow with the requested band count. Pixel arrays stay in GeoTIFF files.

#### KV 缓存影响

Tool summaries append to Session history. The isolated worker uses local file inputs.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 不解码产品专用位、不检测云，也不执行辐射校正。
