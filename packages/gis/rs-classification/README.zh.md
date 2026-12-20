---
description: "准备参考标签并比较网格对齐的分类栅格。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-classification

[English](README.md) | 中文

## 概述

准备参考标签并比较网格对齐的分类栅格。

## 目录

- [用法](#usage)
- [按区域核对标签](#label-agreement-by-region)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux x64 bundle in a writable Session workspace. Each operator-approved asset binds a categorical GeoTIFF and a matching JSON declaration by relative `assets/` path and SHA-256.

Call `raster.reference_mask.prepare` with `inputRaster`, `sourceType: DECLARED_GEOTIFF_REFERENCE`, and a new `outputDir` under `runs/`. The approved `gis-harness/reference-label-input@1.0` declaration carries the raster path and hash, source, source time and version, license and attribution, explicit `sourceNoData`, and a versioned class schema. Its `classes` define output codes and labels. Its `classMap` maps source codes to those classes, and `unknownValues` lists source codes with no assigned class.

Use a self-contained classic GeoTIFF with one unscaled Byte, UInt16 or Int16 band on a declared north-up geographic degree or projected metre grid. Internal GDAL validity masks are supported. Each file is limited to 24 MiB, each axis to 2048 pixels, and each declaration to 16 KiB. Unmasked values must be mapped or explicitly unknown. A declared NoData value must match the raster.

`reference-mask.tif` preserves the grid and stores Byte codes 1–254 for mapped classes, 255 for unknown, and 0 for NoData or internally masked pixels. The receipt counts source NoData and masked pixels separately. `classes.json` carries output class meanings, the output raster SHA-256, and attribution for downstream consumers. The versioned receipt binds all inputs and published files.

Run with the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14 and NumPy 2.3.5 runtime. Invalid or undeclared codes fail before publication. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

<a id="label-agreement-by-region"></a>
## 按区域核对标签

Configure optional `agreementCases` entries with a case ID, reference and candidate GeoTIFFs and their prepared-label declarations, and a separate region declaration. Approve each file by its `assets/` path and SHA-256. An agreement-only workspace can use an empty `assets` list. A relocated GeoTIFF retains the producer declaration's original `raster_ref`. Its contents must match the declared `raster_sha256`.

Call `raster.classification.agreement` with `caseRef` and a new `outputDir` under `runs/`. The paired inputs must share the same declared grid and class schema. Each must be a single-band Byte GeoTIFF with NoData 0 and reserved unknown code 255, with a `gis-harness/reference-label-raster@1.0` declaration. The `gis-harness/label-agreement-regions@1.0` document binds both raster hashes and supplies one to eight disjoint, zero-based pixel windows. Each window has an ID, column, row, width and height.

The matrices use reference rows and candidate columns. A pair containing NoData or an internal-mask exclusion contributes to `excludedNoData`. Among remaining pairs a 255 value contributes to `excludedUnknown`. Ratios use only paired classified pixels, with null for a zero denominator. `agreement.json` contains overall and per-window matrices and row and column class agreement. `receipt.json` binds the approved declarations and outputs. The evidence describes pixel label agreement within the specified windows. Training independence and scientific validity remain unverified.

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

参考掩膜和一致性工作进程申请一个 CPU 线程。每份发布的摘要都包含已检查的主要成果的路径、字节数和 SHA-256。

<a id="model-experience"></a>
## 模型体验

### Declared reference labels

#### 模型可见内容

`raster.reference_mask.prepare` returns output references, class counts, missing-value counts, and the declared reference status. `raster.classification.agreement` returns paired, matching, different, and excluded counts by region, plus references to the matrices and receipt.

#### 令牌影响

Registration contributes a fixed tool declaration. Summaries grow with the number of declared classes. Pixel arrays stay in the GeoTIFF.

#### KV 缓存影响

Tool summaries append to Session history. The worker processes local files without a model request.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 参考标签仅支持声明的 GeoTIFF，未覆盖历史 ENVI 数据。
