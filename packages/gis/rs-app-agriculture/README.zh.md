---
description: "根据 USDA NASS 周报确定玉米播种和出苗进度的时间区间。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-agriculture

[English](README.md) | 中文

## 概述

根据 USDA NASS 周报确定玉米播种和出苗进度的时间区间。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置提供可选州代码和报告中对应的行名。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy the optional Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each grants a declaration and an ordered list of 2–16 source release text files by `assets/` path and exact SHA-256. The declaration uses `gis-harness/nass-corn-progress-input@1.0`. Record publisher `USDA_NASS`, product `CROP_PROGRESS`, seasonYear, license, attribution and each report's releasedOn, source, path and sha256.

Call `agriculture.nass.corn_calendar` with `input`, the two-letter `state`, inclusive `thresholdPercent` from 1 to 100, and a new `runs/<name>` output. The worker consumes the USDA national Crop Progress plain-text layout with both corn tables and the current and previous week columns. It checks publication dates, Sunday periods, stage ordering and comparable adjacent release revisions. Documented zero and unavailable values are kept distinct. Input files are bounded to 256 KiB each.

Both stages report the last supplied valid week below the threshold and the first later supplied valid week at or above it. A seven-day interval is `BRACKETED`. A wider interval is `GAP_BOUNDED`. Missing endpoints produce `LEFT_CENSORED`, `RIGHT_CENSORED`, or `UNAVAILABLE` as appropriate. Dates are week-ending, with the lower endpoint exclusive and the upper endpoint inclusive. An omitted report widens the interval and an unavailable percentage stays blank in `observations.csv`. The result includes an immutable input identity, an observation table, a summary, and a receipt. The worker uses the CPython 3.14.5 standard library without network access.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Corn planting and emergence calendar

#### 模型可见内容

`agriculture.nass.corn_calendar` returns bounded state-level milestone intervals, published endpoint percentages, coverage counts and paths to the observations and receipt.

#### 令牌影响

One tool declaration and a fixed two-stage summary cover any supported release series.

#### KV 缓存影响

Tool arguments and the summary enter Session history. Original report text and the observation table stay in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 数值代表所选周的州级比例，不推断地块日期。
