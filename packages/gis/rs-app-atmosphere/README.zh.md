---
description: "汇总某个 UTC 日通过质检的 AERONET 500 纳米气溶胶光学厚度。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-atmosphere

[English](README.md) | 中文

## 概述

汇总某个 UTC 日通过质检的 AERONET 500 纳米气溶胶光学厚度。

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

配置指定 AOD 的有效范围和缺测值标记。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

`gis-rs-app-atmosphere@0.1.0` registers `atmosphere.aeronet.daily_aod500`. The tool summarizes AERONET Version 3 solar direct-sun Level 2.0 observations in one UTC day at one site. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 and enable its entry. Configure a canonical absolute `workspaceRoot` and one to 32 `inputs` entries. Each entry contains a relative `assets/*.csv` path, lowercase SHA-256, AERONET `site`, and inclusive `start` and `end` dates, in UTC, from the approved download. Use the original `AOD20=1&AVG=10&if_no_html=1` response and a range of up to 32 calendar days. The Session workspace and write policy must match that root. Create `assets/` and `runs/` before invocation. [NASA download specification](https://aeronet.gsfc.nasa.gov/print_web_data_help_v3.html)

Supply the approved `input`, one UTC `day` in `YYYY-MM-DD` form, and an unused `output` of the form `runs/name`. The tool checks the direct-sun Level 2.0 all-points header, each row's quality level, site, date, instrument and observation identity. The 500 nm column is unitless. The documented `-999` code becomes null and is excluded from the arithmetic mean. Finite values from −1 through 100 are accepted as a software guard, including signed low aerosol optical depths. Neither physical clipping nor a minimum sample threshold is applied. Missing days and days without valid 500 nm measurements have distinct statuses and null statistics.

The output directory contains the selected `aod500-observations.json`, `summary.json`, and versioned `receipt.json` with the approved source identity, algorithm, counts and artifact hashes. Operations allow up to 2 MB of CSV, 10,000 file rows, and 2,048 rows for one UTC day, under a 15-second deadline. The isolated worker reads a private snapshot offline. Cancellation waits for the worker to exit. If publication wins a racing cancellation, the error identifies the committed receipt.

The tested variant uses Fedora 43 x86-64, Node 24.18.0, CPython 3.14.5 standard library, bubblewrap and GNU coreutils. AERONET public-domain data are credited to AERONET and the participating site teams. [Data use and attribution](https://aeronet.gsfc.nasa.gov/data_usage.html) · [Python license](https://docs.python.org/3/license.html)

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Daily 500 nm aerosol optical depth

#### 模型可见内容

`atmosphere.aeronet.daily_aod500` returns the site, UTC day, mean and range, valid and missing counts, and artifact references.

#### 令牌影响

The plugin adds one tool declaration and a bounded result. Per-observation values remain in the workspace.

#### KV 缓存影响

The result appends to Session history. Enabling or disabling the tool changes the declaration prefix.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 统计量为单站太阳柱观测的等权样本均值。
