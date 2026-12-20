---
description: "使用 GNU Gama 对固定基准的一维水准网进行平差。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-survey-adjustment

[English](README.md) | 中文

## 概述

使用 GNU Gama 对固定基准的一维水准网进行平差。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

闭合导线诊断只传 `composite`。在 `inputs` 中提供单个获批 JSON，在 `output` 中指定新 `runs/*.json`。按顺序为 `legs` 中各段提供 `eastM`、`northM`、`riseM` 和 `interiorDeg`。在 `options` 中填写 `linearToleranceM`、`angularToleranceArcsec` 和 `elevationToleranceM`。卡片按平差前闭合差绝对值判定，等于限差视为通过。

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-survey-adjustment@0.1.0` registers `survey.adjust_network` for a one-dimensional, redundant leveling network with one hard fixed height. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the package in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision `gama-local` 2.33 separately from the signed GNU source archive or a trusted local build. The plugin distribution contains the MIT adapter and Python parser. GNU Gama is GPL-3.0-or-later and runs as an independent CLI. The tested variant uses Fedora 43 x86-64, GCC 15.3.1 with GNU libstdc++, system Expat 2.8.1, CPython 3.14.5, Bubblewrap and GNU coreutils 9.7. [GNU source and signature](https://ftp.gnu.org/gnu/gama/)

Enable the bundle with canonical absolute `workspaceRoot`, canonical absolute `backendPath`, `backendSha256` and an `inputs` array. Each approval has `path`, lowercase `sha256`, `source`, `sourceVersion`, `license`, `verticalDatum` and `heightType` (`LOCAL` or `ORTHOMETRIC`). Deployment supplies and is responsible for those source history and vertical reference declarations. The tool uses the local file and verifies its digest each time. Create a real `runs/` directory in that workspace and permit Session writes.

```json
{"input":"assets/stroner-levelling-a.gkf","output":"runs/leveling"}
```

The UTF-8 GKF input uses the GNU Gama local namespace, one point fixed by `fix="z"` with explicit height and unknown points marked `adj="z"`. Each directed `dh` has metre value `H_to − H_from` and either positive `stdev` in millimetres or positive `dist` in kilometres. For section length the adapter records and applies `sigma-apr × sqrt(dist)` in millimetres. The file declares `sigma-apr`, `sigma-act="apriori"`, `conf-pr="0.95"` and the source `tol-abs` in millimetres. Gama must retain every observation. The adapter accepts independent observations and a connected network with positive degrees of freedom. It rejects correlated input, mixed observation types, free networks and mixed datum declarations within GKF.

The result directory contains `summary.json`, detailed `adjustment.json`, normalized `normalized.gkf`, Gama's `gama.xml` and a versioned `receipt.json` that binds outputs and input fingerprints. Residuals use adjusted minus observed in metres. The covariance gives upper rows in square metres in explicit point order, scaled by the a priori weights. The fixed height is a hard constraint with no estimated variance. Gama's two-sided 95% consistency test compares the observed unit-weight standard deviation to the declared value. A failing test is reported with the solved values and requires review. Statistical agreement does not establish surveyed accuracy, benchmark stability or fitness for legal deliverables.

The input budget is 1 MiB, 256 points and 4,096 observations. The calculation uses an offline process namespace and a 15-second limit before publication. Cancellation waits for the worker to stop and preserves existing output directories. `OUTCOME_UNKNOWN` requires workspace inspection and blocks further calls in that plugin instance. `OUTPUT_COMMITTED` identifies a receipt when cancellation races successful publication.

原生水准平差在发布前回读结果表，核对解算高程、观测权重、残差平方和与协方差行。`gis.receipt.v2` 核验事实绑定到 `adjustment.json` 的 SHA-256，该文件包含声明的高程类型和垂直基准。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Leveling adjustment

#### 模型可见内容

`survey.adjust_network` takes an approved input path and new output directory. It returns the declared vertical datum, counts, degrees of freedom, weighted residual and global test statistics, and references to the detailed adjustment and receipt.

#### 令牌影响

The response size stays bounded as the network grows. Heights, observations and covariance entries are stored in the detailed adjustment file.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends a bounded result to the Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅处理已授权的一维水准网。
