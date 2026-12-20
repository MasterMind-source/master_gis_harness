---
description: "以固定尺度在 Landsat 红光波段中匹配模板。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-detection

[English](README.md) | 中文

## 概述

以固定尺度在 Landsat 红光波段中匹配模板。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle for a writable Session workspace. Each deployment `inputs` entry approves a `declaration`, `scene`, and `template` by their `assets/` paths and SHA-256 hashes. In a `gis-harness/landsat-template-input@1.0` declaration, give the scene and template references, `product_family` as `LANDSAT_C2_L2_SR`, `band` as `SR_B4`, `unit` as `DN`, and `radiometry` as `UNSCALED_SR_DN`. Record `sensor` as `LANDSAT_8_OLI` or `LANDSAT_9_OLI_2`, a whole-second UTC `acquired`, `product`, `source`, `license`, `template_origin`, `target_label`, `quality_source`, and `quality_encoding` as `255_INCLUDE_0_EXCLUDE_OR_UNKNOWN`. The declaration describes one source acquisition and a template in the same radiometric domain.

Both files must be self-contained classic GeoTIFFs with one unscaled UInt16 band, unit metadata `DN`, NoData 0, and internal 0/255 validity masks. Use the same projected metre CRS and pixel registration on north-up 30-metre grids. Template and scene origins can differ. Every template pixel and every pixel of an eligible search window must be unmasked and nonzero. The template must be nonconstant and measure 3 to 32 pixels on each axis.

Call `raster.detect_template` with the approved declaration path as `input` and an unused `output` under `runs/`. Set `maxMeanDifferenceDn` from 0 to 5000 and `overlapPercent` from 0 to 100. The search slides one pixel at a time. It compares the sum of absolute differences against the DN threshold multiplied by template area, inclusively. It ranks qualifying windows by ascending difference, then row and column, and drops each box whose intersection over union with any previously retained box exceeds the overlap threshold. Set overlap to 100 to keep all qualifying boxes within the result budget.

`detections.csv` contains run-local detection IDs, zero-based XY boxes in pixel-edge coordinates with exclusive maxima, and the integer sum of absolute DN differences. Divide that sum by template area for the mean DN difference. The scene affine transform maps box edges into easting and northing in metres. The `gis-harness/landsat-template-receipt@1.0` receipt binds the declaration, file hashes, grid, thresholds, counts and output readback. A valid search can return a header-only CSV. A search with no eligible window fails.

Use the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime with Bubblewrap. Bounds are 12 MiB per raster, 2,048 pixels per scene axis, 1,048,576 scene pixels, 128 million pixel comparisons, 8,192 qualifying windows and 1,024 retained boxes. Over-budget runs fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTPUT_COMMITTED` identifies the receipt if publication wins cancellation. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

工作进程回读 CSV 后根据场景和模板重新计算每个保留框的得分。主机在发布前核对检测框范围、排序及重叠。工具结果和回执中的 `gis.receipt.v2` 核验值绑定主要产物的 SHA-256。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Landsat template matches

#### 模型可见内容

`raster.detect_template` returns coverage and match counts, coordinate metadata, and references to the boxes and receipt.

#### 令牌影响

Registration adds one fixed tool declaration. Each call returns a bounded summary. Boxes stay in the CSV.

#### KV 缓存影响

The summary appends to Session history. Raster processing stays in the isolated local worker.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 得分表示原始像元值的相似程度，不代表类别概率，也不支持旋转和缩放。
