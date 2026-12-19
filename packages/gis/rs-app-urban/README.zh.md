---
description: "汇总 GHSL 原生网格窗口中的建成区面积。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-urban

[English](README.md) | 中文

## 概述

汇总 GHSL 原生网格窗口中的建成区面积。

## 目录

- [用法](#usage)
- [部署](#deploy)
- [调用](#invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置指定受支持投影下的瓦片分辨率、像元面积和 UInt32 无数据值。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

`gis-rs-app-urban@0.1.0` registers `urban.ghsl.built_surface` for 2020 total built-up surface from the European Commission Joint Research Centre's GHS-BUILT-S R2023A V1.0 1 km World Mollweide GeoTIFF tiles. The package uses DSH Session, sandbox policy, tools and local subprocess services. GIS plugin package, tool and service dependencies are zero.

<a id="deploy"></a>
## 部署

Install the package and select its bundle in a DSH 0.2.2-rc.1 profile. Enable the disabled-by-default `gis-rs-app-urban` entry with a canonical absolute `workspaceRoot` and `inputs` containing one to 32 approved tiles. Create the workspace's `assets/` and `runs/` directories before invocation. Each approval supplies the original tile's relative `path`, lowercase `sha256` and `grid` with `originX`, `originY`, `width` and `height`. Get these from a trusted copy of the original JRC member. The Session's working directory and resolved policy root must match the deployment workspace and permit writes.

```yaml
- id: gis-rs-app-urban
  disabled: false
  config:
    workspaceRoot: /srv/dsh/ghsl
    inputs:
      - path: assets/GHS_BUILT_S_E2020_GLOBE_R2023A_54009_1000_V1_0_R4_C19.tif
        sha256: <lowercase SHA-256 of the TIFF member>
        grid: { originX: -41000, originY: 6000000, width: 1000, height: 1000 }
```

The tested `fedora43-x64-gdal-3.11.5` variant uses Fedora 43 x86-64, CPython 3.14.5, GDAL 3.11.5 with built-in GTiff and PROJ 9.6.2 with its pinned database. It also requires bubblewrap and GNU coreutils with exclusive no-copy rename support. Deploy the host dependencies from their system packages. The npm package ships the worker and its version profile. [GDAL license](https://gdal.org/en/stable/license.html) · [PROJ license](https://proj.org/en/stable/about.html) · [Python license](https://docs.python.org/3/license.html)

<a id="invoke"></a>
## 调用

Supply the approved relative `input`, zero-based `row` and `column` of the window's top-left cell, positive `width` and `height`, and an unused `output` of the form `runs/name`. Bounds are 16,384 whole cells, 8 MB per input, and 30 seconds to prepare the result. The GeoTIFF must match the approval's SHA-256, grid, ESRI:54009 projection, 1 km PixelIsArea transform and UInt32 encoding with NoData 4294967295. The worker uses a read-only snapshot and runs with isolated network, fixed paths, disabled sidecar reads and resource limits.

The tool writes `built-surface.json` with the window transform and top-left row-major square metres, `summary.json` with counts and areas, and `receipt.json` with source, method, execution, checks and output hashes. NoData cells are `null`, while zero records a covered cell with no built-up surface. Each cell is 1,000,000 m² in the equal-area grid. The built fraction divides the sum by valid cell area. Coverage divides valid cells by all requested cells. If every cell is missing, built area and built fraction are `null`. Results publish only after readback to a new directory. Cancellation waits for worker exit. A cancellation racing publication may return a receipt pointer if outputs committed.

The source epoch is a published model estimate. Attribution is to Pesaresi and Politis, European Commission Joint Research Centre. Outputs subset and summarize the original cells. [Product documentation](https://human-settlement.emergency.copernicus.eu/ghs_buS2023.php) · [Dataset DOI](https://doi.org/10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### GHSL built-up surface

#### 模型可见内容

`urban.ghsl.built_surface` returns counts, areas, fractions, status and artifact references, or a bounded error.

#### 令牌影响

The profile adds one tool schema and a fixed-size result. Cell values stay in a workspace artifact.

#### KV 缓存影响

The request and summary enter Session history. Enabling or disabling the tool changes the tool-schema prefix.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 一次处理一个 2020 年总建成区瓦片。
