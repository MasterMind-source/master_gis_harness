---
description: "按公布的多边形面积统计 USGS MTBS 训练数据中的火烧严重程度。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-wildfire

[English](README.md) | 中文

## 概述

按公布的多边形面积统计 USGS MTBS 训练数据中的火烧严重程度。

## 目录

- [用法](#usage)
- [安装与配置](#install-and-configure)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置固定源压缩包、投影坐标系、地理数据库和火场图层，并设定要素面积容差。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

`wildfire.mtbs.severity_area` summarizes the five training severity classes in the USGS and USDA Forest Service MTBS Habitat Management 2024 archive. The supported layers are Vista (2001) and Aspen (2009), both one-year post-fire extended assessments. The tool sums the published `SHAPE_Area` attributes and checks each polygon's area in NAD83(HARN) / UTM zone 12N (EPSG:3742).

<a id="install-and-configure"></a>
## 安装与配置

Install `@deepseek-ai/dsh-gis-rs-app-wildfire` as a DSH bundle with the native Session, sandbox policy, tools and local subprocess services. The package has zero GIS plugin, tool and service dependencies. Its offline Linux x86-64 backend requires Bubblewrap with unprivileged namespaces, GNU coreutils, CPython 3.14.5, GDAL 3.11.5 OpenFileGDB, PROJ 9.6.2 and GEOS 3.14.1. Registration probes the runtime versions and verifies the PROJ database digest. Node.js 24.9+ and DSH 0.2.2-rc.1 are supported.

Keep [the original USGS ZIP](https://edcintl.cr.usgs.gov/downloads/sciweb1/shared/MTBS_Fire/downloads/Habitat_Management_2024.zip) under the configured Session workspace's `assets/` directory and create its `runs/` directory. Enable the bundle with the absolute, canonical `workspaceRoot` and approved relative `inputs` entries containing `path` and `sha256`. This release accepts the 2024 archive digest `efcc253179b44c6dc0455cac67965618a781a6cd04bbed45fdfa5c8a7b066d2b`. Credit the MTBS program. [USGS usage policy](https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits)

Call the tool in a writable Session rooted at that workspace.

```json
{"input":"assets/Habitat_Management_2024.zip","fire":"Vista","output":"runs/vista"}
```

The tool publishes `summary.json` and a versioned `receipt.json` in the new output directory. The receipt records input source history and digest, the area method, the output digest, backend versions and execution identity. Existing output directories are preserved. The input limit is 50 MB, the feature limit is 20,000, and the deadline is 30 seconds.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Training fire severity areas

#### 模型可见内容

`wildfire.mtbs.severity_area` returns the original five severity labels, projected area totals, feature counts, source identity and receipt references.

#### 令牌影响

One tool declaration and five summary rows enter the context. The archive and detailed polygon geometries stay in local storage.

#### KV 缓存影响

The tool appends each result to Session history. Enabling or disabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 五种类别沿用训练图层定义，面积和可能包含重叠部分。
