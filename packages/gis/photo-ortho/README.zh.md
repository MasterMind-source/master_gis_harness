---
description: "在固定 GDAL 网格上镶嵌已完成正射定位的 GeoTIFF。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-ortho

[English](README.md) | 中文

## 概述

在固定 GDAL 网格上镶嵌已完成正射定位的 GeoTIFF。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional bundle through the DSH Host to register `photo.ortho_process`. Configure an authorized Session workspace and an ordered raster set. Each set binds relative paths and SHA-256 digests, plus an explicit EPSG code, upper-left pixel corner, pixel size, width and height. Invoke the Tool with `mode: MOSAIC_GEOREFERENCED`, `dataset_ref`, and an unused `output_name`.

Inputs are two to four north-up, orthoreferenced byte GeoTIFFs in the target's projected metre CRS. The recipe accepts three-band RGB with all pixels valid, or four-band RGBA with binary alpha. RGB values of zero remain valid when alpha is opaque. The worker resamples each raster with GDAL nearest-neighbour and assigns each destination pixel to the last valid source in the declared order. Output alpha is 255 for covered cells and 0 for uncovered cells. The coverage window is the smallest pixel-aligned rectangle containing all valid cells. The result counts uncovered cells inside and outside that window separately.

GDAL 3.11.5, PROJ 9.6.2 and Python 3.14 run with a fixed PROJ database in an isolated CPU worker. The Host verifies the raster, counts and hashes before publishing `mosaic.tif`, `summary.json` and `receipt.json` together. The GeoTIFF has four byte bands, with the approved grid and a binary coverage band.

覆盖像元数和覆盖窗口取自重新读取的 GeoTIFF alpha 波段。`evidence` 将这些计数及重叠像元数绑定到拼接图的文件摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Mosaic availability and results

#### 模型可见内容

When the Host admits `photo.ortho_process`, the model selects an authorized set and an output name. A successful result includes the grid, coverage window, counts of uncovered cells inside and outside that window, and references to the GeoTIFF and receipt.

#### 令牌影响

Tool admission contributes a fixed declaration. Each call adds a bounded text result with up to four source records. Image pixels stay in the GeoTIFF.

#### KV 缓存影响

Calls append their results to Session history. Changes in tool admission can change the declaration in a later request. The tool performs the GDAL operation locally and adds no independent model request.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅接受同一坐标系的 RGB 影像，不执行相机和地形校正。
