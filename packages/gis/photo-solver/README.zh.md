---
description: "在本机 CPU 上用 OpenCV SIFT 与单应矩阵匹配一对 JPEG。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-solver

[English](README.md) | 中文

## 概述

在本机 CPU 上用 OpenCV SIFT 与单应矩阵匹配一对 JPEG。

## 目录

- [用法](#usage)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

The optional bundle exposes the native DSH Tool `photo.match_features`. An operator configures a canonical Session workspace and an independent pinned wheel directory, then approves ordered JPEG pairs by relative path and SHA-256. The Tool accepts `dataset_ref`, an unused `output_name` under `runs/`, and `geometry_model: HOMOGRAPHY`. Both source paths must resolve to regular read-only inputs in the authorized workspace.

The Linux x86-64 CPU backend uses CPython 3.14, Bubblewrap, OpenCV headless 4.13.0 and NumPy 2.4.6. Provision the pinned wheel filenames and hashes from the distributed backend profile before enabling the bundle. The worker uses isolated read-only input copies, one thread, no network, and bounded JPEG pixels, features, memory, CPU time and wall time.

The fixed recipe uses SIFT, mutual BF/L2 ratio filtering at 0.75, and homography RANSAC with a three-pixel threshold. Retained candidates satisfy forward and inverse residual limits, at least 16 inliers and at least four occupied cells in each 4×4 image grid. Feature extraction reduces the longest side to at most 2,000 pixels when needed, then maps the pixel centers back to the original JPEG before geometric estimation. Coordinates are x right and y down from the stored JPEG raster's top-left, in pixels. EXIF orientation is ignored. A successful run publishes `tie-points.csv`, `summary.json` and `receipt.json` as one exclusive directory. Stable CSV columns identify the corresponding feature indices, coordinates and errors. The receipt identifies sources, tool and call, backend and wheel digests, settings, coverage and produced bytes.

<a id="interaction-details"></a>
## 交互说明

The model selects only an operator-approved pair and an unused output name. It receives a bounded summary with counts, residuals, coverage and product references. Source image bytes stay outside the prompt.

工作进程重新读取 CSV 坐标并复算正向和逆向投影。`evidence` 将核验的记录数和双向传递误差的第 95 百分位数绑定到 CSV 摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `photo.match_features` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅估计单一局部单应关系，地形起伏、大基线与重复纹理会影响结果。
