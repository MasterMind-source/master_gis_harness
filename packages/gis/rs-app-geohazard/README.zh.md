---
description: "在指定的 NASA 全球滑坡目录中筛选已报告事件。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-geohazard

[English](README.md) | 中文

## 概述

在指定的 NASA 全球滑坡目录中筛选已报告事件。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置为获准的同格式 CSV 导出文件固定版本、SHA-256、字节数和行数。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

`gis-rs-app-geohazard@0.1.0` registers `geohazard.landslide.inventory`. It screens a fixed NASA Global Landslide Catalog export by reported point and calendar date. Its 11,033 event records include a variety of reported triggers, with source categories and location accuracy preserved. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 and enable its entry with the native Session, sandbox policy, tools and local subprocess services. The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with the standard-library CSV parser, Bubblewrap with unprivileged user namespaces and GNU coreutils. The worker runs without network access.

Copy the [original NASA CSV](https://data.nasa.gov/docs/legacy/Global_Landslide_Catalog_Export/Global_Landslide_Catalog_Export_rows.csv) under the configured canonical `workspaceRoot` in `assets/`. Create `runs/` and enable workspace writes. Each deployment `inputs` entry contains a relative `path` and the approved SHA-256 `2c4898899dd4f373c4320e121c5b655ebb5394d431fa42e57ec4828d07d48b04`. The offline reader validates the fixed source revision, encoding, fields and geometry. NASA publishes the CSV for public access and does not specify a dataset license. The package includes code and documentation, and generated features contain factual fields with a source history receipt. [NASA data catalog](https://data.nasa.gov/dataset/global-landslide-catalog-export)

```json
{"input":"assets/Global_Landslide_Catalog_Export_rows.csv","west":80,"south":26,"east":89,"north":31,"startDate":"2015-01-01","endDate":"2015-12-31","output":"runs/himalaya"}
```

Bounds and dates are inclusive. Longitudes below the western boundary in the `east` argument indicate an antimeridian crossing. The coordinate order is longitude, latitude in CRS84. Dates retain the reported calendar day. Output includes `summary.json`, RFC 7946 `inventory.geojson` and a versioned `receipt.json` with input and output hashes. Blank source classifications become JSON null. An empty search publishes an empty FeatureCollection and returns `NO_MATCHES`.

An approved source is limited to 10 MB and 12,000 records, with a 30-second deadline. The plugin refuses existing output paths and waits for the worker to exit when cancelled. Its receipt identifies a completed publication if cancellation races the final rename.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Reported landslide inventory

#### 模型可见内容

`geohazard.landslide.inventory` returns matched report counts, category, trigger and location-accuracy groups, and references to the features and receipt.

#### 令牌影响

The plugin adds one tool declaration and a compact summary. Individual event points remain in the local GeoJSON.

#### KV 缓存影响

Each invocation appends a tool result to Session history. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 目录覆盖程度和定位精度随报告来源而异。
