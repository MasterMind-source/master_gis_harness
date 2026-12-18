---
description: "通过固定的 QGIS Processing 算法计算多边形质心。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-qgis-processing

[English](README.md) | 中文

## 概述

通过固定的 QGIS Processing 算法计算多边形质心。

## 目录

- [用法](#usage)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

This optional package owns `gis_ext_qgis_processing.run`. It runs only `native:centroids` with one centroid per valid projected Polygon or MultiPolygon feature. The result is a new GeoPackage. Centroids can fall outside source polygons and output FIDs can change.

Enable the bundled Cordis patch with canonical deployment paths for Python with GDAL, Bubblewrap, `qgis_process` and a Session workspace. Pin the QGIS version and binary SHA-256. The worker uses a private network namespace and passes a fixed argument vector to QGIS with third-party plugins and Python disabled. Inputs are snapshotted and outputs are independently reopened before exclusive publication.

<a id="interaction-details"></a>
## 交互说明

The tool accepts one Session-relative GeoPackage and explicit layer, the pinned algorithm, `allParts: false`, and a new output name. It returns a bounded structured receipt containing source and result identities. Refusals return through the native tool error path.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_qgis_processing.run` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅处理投影单位为米、几何有效且规模受限的二维多边形。 The first release covers bounded, valid, two-dimensional polygon layers in projected metre coordinates. Other algorithms, other geometry dimensions and formats, whole-platform installation, and scientific data suitability remain open.

When the host maps the tool to a GIS route, execution requires the current native route and an exclusive lease on the mapped target.
