---
description: "用 QGIS 几何运算计算已知测站的二维网格放样。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-survey-engineering

[English](README.md) | 中文

## 概述

用 QGIS 几何运算计算已知测站的二维网格放样。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-survey-engineering@0.1.0` registers `survey.setout_points` for approved engineering LOCAL grid files. It reports horizontal grid distances, azimuths clockwise from grid north, and clockwise angles from an approved backsight. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested backend uses Fedora 43 x86-64 QGIS and python3-qgis 3.44.12, CPython 3.14, Bubblewrap and GNU coreutils. The package verifies the native Python binding and QGIS core library fingerprints before import. Provision QGIS through the system package manager. [QGIS planar geometry API](https://api.qgis.org/api/classQgsPointXY.html)

Enable the bundle with a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval supplies `path`, lowercase `sha256`, `crs`, `orientationRef`, `controlApproval`, `source`, `sourceVersion` and `terms`. Supply a real `runs/` directory and a Session with workspace writes. The input file is a local `assets/*.setout.json` document approved by hash.

```json
{"input":"assets/site.setout.json","output":"runs/site-setout"}
```

Input version `1` uses a station and backsight with `id`, `easting_m` and `northing_m`, a declared backsight `azimuth_rad`, and a nonempty `targets` array of such points. The file declares `crs` as a LOCAL grid identifier, `axis_order` as `E_N`, `linear_unit` as `m`, `angle_convention` as `clockwise_from_grid_north`, and `distance_type` as `grid_horizontal`. Its `orientation_ref` must match deployment approval. The file's `backsight_tolerance_rad` must lie from 1e-10 to 0.01 rad. The difference between the declared and coordinate-derived backsight azimuth must satisfy that tolerance. This is a consistency check on the approved geometry.

The profile allows up to 4,096 targets, 1 MiB of input, coordinate magnitude up to 10,000,000 m, and each sight from 0.001 to 100,000 m. Each target has a unique ID and direction and azimuth in `[0, 2π)`. Output `setout.json`, `summary.json` and `receipt.json` publish as one directory. The tool verifies forward reconstruction and identities before publication. Cancellation waits for the worker to exit. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication. `OUTCOME_UNKNOWN` blocks further work in the instance pending review.

宿主根据已批准的局部网格设计独立复算每行距离和方位角，并核验相对角和坐标重建。调用结果和落盘收据均包含绑定到 `setout.json` SHA-256 的 `gis.receipt.v2` 核验事实。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Local grid setout

#### 模型可见内容

`survey.setout_points` returns the approved LOCAL grid, station and backsight IDs, target count, distance range, orientation consistency, first result and output references.

#### 令牌影响

The response size stays bounded for large target sets. Per-target output is stored in the setout file.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends one bounded result to the Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具接收已批准的二维 LOCAL 格网坐标，要求测站和定向已知。实地距离和尺度改正、CRS 变换、自由设站、高程、线路、断面、多期变形及外业精度需另行验证。
