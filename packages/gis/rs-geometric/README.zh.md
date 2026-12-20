---
description: "检查同一网格上两幅 GeoTIFF 内容的平移偏差。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-geometric

[English](README.md) | 中文

## 概述

检查同一网格上两幅 GeoTIFF 内容的平移偏差。

## 目录

- [用法](#usage)
- [适用场景](#when-to-use)
- [输入、输出与错误](#inputs-outputs-and-errors)
- [运行环境与范围](#runtime-and-scope)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Evaluate translation candidates from two approved, same-grid continuous GeoTIFF bands. The plugin publishes five local diagnostics, a common candidate when the local estimates support one, and a versioned receipt.

Call `raster.registration.evaluate` with `reference`, `target`, `referenceBand`, `targetBand`, and `output`. Use declared `assets/*.tif` references, one-based band indices, and a new `runs/name` output.

<a id="when-to-use"></a>
## 适用场景

Use the tool for local translation evidence in comparable continuous imagery. Keep the Session workspace and deployment asset list available.

<a id="inputs-outputs-and-errors"></a>
## 输入、输出与错误

The deployment approves each file and band by path, SHA-256, source, license, quantity, and unit. The Session supplies an existing `runs` directory. Files must be self-contained classic GeoTIFF, 128 to 2048 pixels per dimension, at most 4,194,304 pixels and 40 MiB each. Bands support Byte, UInt16, Int16 and Float32. The north-up projected metre CRS, transform, shape, and pixel registration must agree exactly. Finite samples and embedded NoData govern support. Use continuous imagery with compatible contrast polarity.

The result reports five 32×32 gradient windows, a ±8 pixel search, normalized correlation peaks, distinct-peak margins, and local estimates. The conventional direction is `target(x+dx,y+dy)` corresponding to `reference(x,y)`. Columns increase rightward and rows downward. The common candidate requires at least three noncollinear accepted windows and maximum vector deviation of 0.75 pixel from the component median. `INSUFFICIENT_WINDOWS` and `INCONSISTENT_WINDOWS` publish diagnostics with a null common shift. Results preserve pixel registration and CRS WKT, alongside explicit unverified independent registration quality. An output consists of `diagnostic.json` and `receipt.json` with a SHA-256 binding.

`PATH_DENIED`, `GRID_MISMATCH`, `BAND_INVALID`, and `UNSUPPORTED_VALIDITY` identify fixable input failures. `CANCELLED` confirms the call stopped before publication. `OUTCOME_UNKNOWN` requires workspace reconciliation before retry. `OUTPUT_COMMITTED` directs the caller to the receipt.

<a id="runtime-and-scope"></a>
## 运行环境与范围

Linux x64, Fedora 43, CPython 3.14, GDAL 3.11.5, PROJ 9.6.2 (pinned proj.db), NumPy 2.3.5, Bubblewrap, and GNU coreutils. The package ships its worker and profile, and uses the operator-provisioned runtime. Native DSH tools, sessions, sandbox policy, and local subprocess are the host services. Inputs are standard files. GIS plugin dependencies are zero.

诊断应用波段定标并要求定标后的有效值为有限数，同时核对非共线窗口的偏移一致性。结果中的通过窗口数与诊断 JSON 绑定。工具结果和回执中的 `gis.receipt.v2` 核验值绑定主要产物的 SHA-256。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Same-grid registration diagnostics

#### 模型可见内容

`raster.registration.evaluate` receives two approved bands and a new output directory. It returns five local diagnostics, the common pixel offset candidate when supported, and the references to the diagnostic and receipt.

#### 令牌影响

Registration adds a fixed tool declaration. Each call adds a bounded result with five windows. Raster pixels stay in the input files.

#### KV 缓存影响

Results append to Session history. The local worker runs independently of model requests.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 固定五窗口仅检查候选平移，未覆盖 ENVI 或外部掩膜。
