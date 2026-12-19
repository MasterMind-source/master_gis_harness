---
description: "汇总经过质量筛选的 FLUXNET2015 逐日生态系统净碳交换量。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-ecosystem

[English](README.md) | 中文

## 概述

汇总经过质量筛选的 FLUXNET2015 逐日生态系统净碳交换量。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

使用 `minQualityPercentFloor` 为调用时填写的质量阈值设定下限。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each approval binds `declaration` and `data` files under `assets/` by `path` and `sha256`. The tool uses DSH Session, sandbox policy, tools and local subprocess services. The isolated worker uses CPython 3.14.5 and its standard library.

The declaration uses `gis-harness/fluxnet-daily-nee-input@1.0` with product `FLUXNET2015_FULLSET_DD`, `site`, `startYear`, `endYear`, `fileVersion`, `variable` (`NEE_VUT_REF`), `dailyUnit` (`gC m-2 d-1`), `qualityVariable` (`NEE_VUT_REF_QC`), `timeBasis` (`LOCAL_STANDARD_TIME`), `signConvention` (`POSITIVE_TO_ATMOSPHERE`), `missingValue` (`-9999`), `license`, `attribution`, `source` and `data`. Retain the published `FLX_<site>_FLUXNET2015_FULLSET_DD_<startYear>-<endYear>_<fileVersion>.csv` filename and UTF-8 CSV header. The parser requires `TIMESTAMP` in `YYYYMMDD`, `NEE_VUT_REF` and `NEE_VUT_REF_QC`. It accepts up to 16 MiB and 23,000 rows, with distinct ascending dates within the declared years.

Call `ecosystem.fluxnet.daily_nee` with `input`, inclusive `startDate` and `endDate` in `YYYY-MM-DD`, `minQualityPercent` from 0 to 100, and a new `runs/<name>` output. The window spans up to 366 days. The published daily QC fraction includes measured and good-quality gap-filled subdaily values. An observed day is included when both variables are available and QC meets the cutoff. `daily-nee.csv` preserves the parsed daily values, ISO dates and inclusion status. A missing date, missing NEE, missing QC and low QC have distinct status codes. When both values are missing, the row is marked `MISSING_NEE`.

The summary gives coverage and the sum over included days in `gC m-2`. `netGCarbonPerM2` and a signed flux direction require complete coverage. A positive net exchange represents release to the atmosphere, a negative value represents uptake and exact zero is reported separately. Both totals use exact decimal strings or `null`. The tool publishes the CSV, summary and versioned receipt with input and output hashes in a single operation.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Daily net ecosystem carbon exchange

#### 模型可见内容

`ecosystem.fluxnet.daily_nee` returns a compact daily-window summary with signed totals, the coverage counts and receipt references.

#### 令牌影响

One tool declaration and a fixed-size summary cover windows of 1 to 366 days.

#### KV 缓存影响

The arguments and summary enter Session history. The source CSV and row-level output stay in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅反映指定通量塔产品和时间窗口，不补值或空间外推。
