---
description: "检查 GPS RINEX 2.11 观测数据并保存质检记录。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-gnss-processing

[English](README.md) | 中文

## 概述

检查 GPS RINEX 2.11 观测数据并保存质检记录。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-gnss-processing@0.1.0` registers `gnss.inspect_observation`. It reports coverage, timing, observation availability and loss-of-lock indicators for a bounded GPS RINEX 2.11 observation scan. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision the hash-locked GeoRinex 1.16.2 Linux x86-64 CPython 3.14 runtime with the delivery wheelhouse and offline installer. Its `runtime-manifest.json` SHA-256 is `80133f4b410805870f369cd78e7ef93956a58344596a5fff616ff9e0bc34fc94`. The runtime manifest identifies every installed file before import. Bubblewrap runs the reader without network access. [GeoRinex distribution](https://pypi.org/project/georinex/1.16.2/)

Enable the bundle with canonical absolute `workspaceRoot`, canonical absolute `runtimeRoot`, and an `inputs` array. Each approval includes a path under `assets/`, the exact lowercase `sha256`, `source`, `sourceVersion` and `terms`. Supply a plain observation file and create a real `runs/` directory with Session write permission.

```json
{"input_path":"assets/ab020270.21o","max_epochs":120}
```

The byte limit is 4 MiB. The epoch limit is 4,096 by default and callers may request a smaller prefix. A complete scan reports the total. A limited scan reports `EPOCH_LIMIT` and a null total, and its counts and checks cover only the scanned prefix. The supported input is explicit GPS time and GPS RINEX 2.11 OBS. The adapter retains seven decimal places in source timestamps and leaves their timescale intact. It accepts ordinary observations, the power-interruption flag, and comment-only header events.

Observation opportunities comprise each declared code for each tracked satellite at each scanned epoch. Blank and numeric-zero fields count as missing. The parser counts loss-of-lock bit zero among present carrier-phase observations with a recorded LLI. A warning records source flags. Independent cycle-slip detection requires separate validation. The sampling check compares successive source epochs with the header's declared interval. Missing interval metadata or missing LLI evidence produces an unknown check.

The host publishes `inspection.json`, `summary.json` and `receipt.json` together in a run directory derived from the Session and call identity. The receipt records source and output hashes, the verified runtime, scan scope and check statuses. The deadline is 25 seconds before publication. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication. `OUTCOME_UNKNOWN` blocks further calls in that instance pending inspection.

读取器逐历元、卫星和观测码核对 GeoRinex 的观测值存在性，并检查回读报告中的分码计数、GPS 采样间隔和载波相位失锁指示。调用结果和落盘收据均包含绑定到 `inspection.json` SHA-256 的 `gis.receipt.v2` 核验事实。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### RINEX observation inspection

#### 模型可见内容

`gnss.inspect_observation` 只接受 `input_path` 和可选的 `max_epochs`，返回 GPS 观测覆盖范围、有效与缺失计数、时间和失锁指示检查结果。工具自动将文件保存到 `runs/gnss-*`，可通过返回的 `inspectionRef` 和 `receiptRef` 定位报告与收据。

#### 令牌影响

The response size is bounded independently of the file length. The per-code and satellite inventory goes to the inspection file.

#### KV 缓存影响

Enabling the bundle adds one tool declaration. Each invocation appends one bounded result to the Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 不处理压缩文件、混合系统和 RINEX 3 或 4 数据。
