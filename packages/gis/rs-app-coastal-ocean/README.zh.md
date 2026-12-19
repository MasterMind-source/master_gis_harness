---
description: "根据 NOAA 核验水位比较海岸影像采集时的潮位。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-coastal-ocean

[English](README.md) | 中文

## 概述

根据 NOAA 核验水位比较海岸影像采集时的潮位。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置可收紧行数和字节数上限，并为对照数据指定采样间隔。已验证的 NOAA 数据声明使用六分钟观测值。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy this Linux x86-64 package with an absolute `workspaceRoot` and one or more `inputs` approvals. Each entry binds `declaration` and `data` JSON files under `assets/`, by exact path and SHA-256. The plugin uses native DSH Session, sandbox policy, tools and local subprocess services. A CPython 3.14.5 standard-library worker runs without network access.

The declaration uses `gis-harness/coops-water-level-input@1.0`. Set `sourceKind` to `NOAA_COOPS_DATA_API`, `product` to `water_level`, `stationId` to the seven-digit CO-OPS ID, `datum` to `MLLW`, `datumEpoch` to the published nineteen-year epoch, `intervalMinutes` to `6`, `timeBasis` to `UTC`, and `levelUnit` to `m`. Bind `data`, `license` (`US_PUBLIC_DOMAIN`), `attribution` and the original NOAA query as `source`. That query must specify the same station, product and datum and request metric JSON in GMT. Local control fixtures use `CONTROL`, `CC0-1.0` and a `urn:gis-harness:coastal-control:` source. The worker checks the original response shape, station, a 1 MiB input limit, and at most 7,440 ascending records on the six-minute grid.

Call `coastal_ocean.tide.compare` with the `input` declaration, `firstUtc` and `secondUtc` as ISO timestamps with Z, seconds and optional microseconds, `maxDeltaMm` as an inclusive whole-millimetre threshold, and a new `runs/<name>` path in `output`. Each instant returns an exact gauge level or a linear interpolation between adjacent observations six minutes apart. Eligibility requires a finite level, verified quality `v` and all four verified flags clear. An out-of-range instant, series gap, preliminary or inferred record, missing level, or unknown flags yields an explicit match state with a null level. The tool never extrapolates or substitutes predictions.

When both levels are available, the tool compares the absolute unrounded difference against `maxDeltaMm` and reports the signed difference as second minus first. The displayed levels and differences are metre strings rounded half-even to six decimal places. The product includes candidate gauge endpoints and their quality flags. The summary and versioned receipt bind input data, request and output identities.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Gauge tide comparison

#### 模型可见内容

`coastal_ocean.tide.compare` returns station and datum, the two match states and levels, the gauge difference, and product and receipt references.

#### 令牌影响

The tool returns a fixed-size comparison for any supported gauge series.

#### KV 缓存影响

The request and comparison enter Session history. Original gauge observations and the endpoint proof stay in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 只适用于指定验潮站与潮汐基准。
