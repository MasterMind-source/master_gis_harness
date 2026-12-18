---
description: "汇总 Copernicus EMS 公布的洪水及洪水痕迹要素面积。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-flood

[English](README.md) | 中文

## 概述

汇总 Copernicus EMS 公布的洪水及洪水痕迹要素面积。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-rs-app-flood@0.1.0` registers `flood.cems.delineation_area`. It consumes the original Copernicus EMS Rapid Mapping DEL `observedEventA` GeoJSON, sums published feature hectares for `Flooded area` and `Flood trace`, and reports geodesic areas for valid original polygons. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1, enable its entry, and configure one canonical absolute `workspaceRoot` and one to 32 `inputs`. Each approval supplies the relative `path`, lowercase SHA-256 and `acquisitions` from official product metadata. Each acquisition supplies `sensor` and UTC `acquiredAt`. Store the original file under `assets/` with its published `EMSR…_AOI…_DEL_…_observedEventA_v….json` name. Create `runs/` in the Session workspace and enable workspace writes.

Supply the approved `input` and an unused `output` such as `runs/valencia`. The reader validates the layer name, explicit CRS84 longitude-latitude axis, two-dimensional polygon structure, flood event label, known notation and bounded per-feature `area` in hectares. Published values are summed in integer millionths of a hectare. The geodesic-area column is null for topologically invalid features. Published areas remain present for those same features and the summary flags incomplete geometry QC. Empty collections return `NO_FEATURES`.

The operation emits `flood-features.json`, `summary.json` and a versioned `receipt.json` with original identity, acquisition metadata, method and file digests. Limits are 24 MB, 8,192 features, 800,000 vertices and a 30-second deadline. The worker reads a private input snapshot offline. Cancellation waits for worker exit. A cancellation that loses to publication returns a committed receipt reference. An uncertain worker or publication outcome blocks a retry.

The tested variant uses Fedora 43 x86-64, Node 24.18.0, GDAL 3.11.5, PROJ 9.6.2 with its pinned database, GEOS 3.14.1, CPython 3.14.5, bubblewrap and GNU coreutils. The package ships the backend script and version profile. Attribute the source activation and layer to the Copernicus Emergency Management Service (© European Union). [CEMS terms](https://mapping.emergency.copernicus.eu/terms-and-conditions/) · [GDAL license](https://gdal.org/en/stable/license.html)

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Flood and flood-trace areas

#### 模型可见内容

`flood.cems.delineation_area` returns activation and product identifiers, separate reported areas for both classes, original-geometry QC counts and receipt references.

#### 令牌影响

The tool contributes one declaration and a bounded class summary. Per-feature values remain in local artifacts.

#### KV 缓存影响

Tool results append to Session history. Enabling or disabling the tool changes the declaration prefix.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 逐要素求和可能重复计入重叠区域。
