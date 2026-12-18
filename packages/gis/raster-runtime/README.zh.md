---
description: "提供栅格处理共用的 Python 和 GDAL 运行资源。"
kind: package-reference
---

# @deepseek-ai/dsh-raster-runtime

[English](README.md) | 中文

## 概述

提供栅格处理共用的 Python 和 GDAL 运行资源。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

This internal package contains bounded Python/GDAL descriptor, snapshot, grid-comparison and no-replace publication primitives shared by the raster Plugin packages. It is not a logical GIS Plugin, registers no Cordis entry and exposes no Tools or Services.

`gis-raster-io`, `gis-raster-grid` and `gis-raster-algebra` consume this runtime independently. They do not depend on one another and retain their own Tool contracts, validation policy and package lifecycle.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-raster-runtime` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 内部资源包不能独立挂载为工具。
