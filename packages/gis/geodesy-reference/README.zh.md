---
description: "使用 NOAA GEOID18 美国本土第 4 网格计算 NAD83(2011) 与 NAVD88 高程关系。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-geodesy-reference

[English](README.md) | 中文

## 概述

使用 NOAA GEOID18 美国本土第 4 网格计算 NAD83(2011) 与 NAVD88 高程关系。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-geodesy-reference@0.1.0` registers `geodesy.reference.geoid18_height`. It evaluates the corrected GEOID18 CONUS grid 4 and reports the modeled NAVD88 height from an NAD83(2011) ellipsoid height at coordinate epoch 2010.0. GIS plugin package, tool and service dependencies are zero.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

参考配置提供参考框架、历元、垂直基准、椭球、格网哈希与布局，以及高程异常的缩放系数和偏移量。自定义格网沿用小端文件头和内部样条。调用方提供所声明框架中的坐标，操作者另行批准格网字节。

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 with native Session, sandbox policy, tools and local subprocess services. Enable it with an absolute canonical `workspaceRoot` and `inputs` entries containing a relative `path` and the approved `sha256`. Put the [corrected NOAA grid](https://www.ngs.noaa.gov/PC_PROD/GEOID18/Format_pc/g2018u4.bin) under `assets/`, create `runs/` and enable workspace writes. The accepted digest is `17f11f6b1f3d0078fbf89ed2bf462ceed2916fcab3d8f4e464a7c6a57afff018`.

```json
{"input":"assets/g2018u4.bin","latitude":41.5666666667,"longitude":-72.65,"ellipsoidHeightM":0,"frame":"NAD83(2011)","coordinateEpoch":2010.0,"verticalDatum":"NAVD88","output":"runs/height"}
```

Coordinates are signed decimal degrees and heights are in metres. For points within a complete grid interior window, the tool applies a separable 6×6 natural spline and returns `H = h − N`, with orthometric height `H`, input ellipsoid height `h` and modeled geoid height `N`. It checks the frame, epoch and datum declarations and rejects outside and near-edge points. Establish that the surveyed location and coordinate source are appropriate for NAVD88 before using the model. [NOAA GEOID18 technical details](https://geodesy.noaa.gov/GEOID/GEOID18/geoid18_tech_details.shtml)

The result directory contains `summary.json` and a versioned `receipt.json` with the model release, source history, input and output hashes. The offline Linux x86-64 variant uses Node 24, CPython 3.14.5, Bubblewrap and GNU coreutils. The grid budget is 5.5 MB with a 30-second deadline. The tool protects existing outputs and waits for worker exit on cancellation.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Geoid18 height evaluation

#### 模型可见内容

`geodesy.reference.geoid18_height` returns the frame, epoch, datum, geoid height, modeled orthometric height and receipt references.

#### 令牌影响

The tool adds one declaration and one numeric summary per invocation. Grid cells stay in the local artifact.

#### KV 缓存影响

Each invocation appends a result to the Session history. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅覆盖修订版第 4 网格内部，未验证不确定度网格。
