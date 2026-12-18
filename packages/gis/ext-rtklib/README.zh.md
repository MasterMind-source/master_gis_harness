---
description: "在已授权的离线环境运行 RTKLIB GPS L1 单点定位。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-rtklib

[English](README.md) | 中文

## 概述

在已授权的离线环境运行 RTKLIB GPS L1 单点定位。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-ext-rtklib@0.1.0` registers `ext.rtklib.submit`. This call runs synchronously through the native DSH Session and publishes a raw RTKLIB solution, per-epoch JSON and a versioned receipt. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the package in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision the audited Linux x86-64 `rnx2rtkp` build from official RTKLIB `v2.4.3-b34`, commit `180043ee24b6d2b168f98b64be15f69d50046b1a`. The plugin verifies binary SHA-256 `bc22e5f2b8ca860842f6faa461cc3db8bc704097bcb7ac8eb65c6e46af4690ba`. The build uses Fedora 43 GCC 15.3.1, `-std=gnu11 -O2 -DNFREQ=3 -DNEXOBS=0`, system glibc and libm. Runtime uses CPython 3.14, Bubblewrap and GNU coreutils. The MIT plugin distribution excludes the separately provisioned BSD-2-Clause binary. [RTKLIB source and license](https://github.com/tomojitakasu/RTKLIB/tree/v2.4.3-b34)

Enable with canonical absolute `workspaceRoot`, canonical absolute `backendPath` and a `datasets` array. Each entry has `id`, `station`, `source`, `sourceVersion`, `terms`, and `observation` and `navigation` objects with a relative `path` under `assets/` and lowercase `sha256`. Approve a specific OBS/NAV pair in deployment. Create `runs/` and enable Session workspace writes.

```json
{"dataset":"gsi-0759","output":"runs/gsi-single"}
```

The verified profile uses plain GPS RINEX 2.10, explicit GPST, L1 C1 pseudorange, broadcast ephemerides and ionosphere correction, Saastamoinen troposphere and a 15-degree elevation mask. The observation header may carry L1, L2 and P2 fields alongside C1. The fixed solution uses C1 only. Satellite lists fit one epoch header line. Each input is limited to 4 MiB, with at most 4,096 observation epochs within 24 hours and 4,096 NAV records. The sandbox has a 15-second pre-publication deadline, CPU and memory limits, and no network.

The native `solution.pos`, parsed `positions.json`, `summary.json`, effective `gps-single.conf` and `receipt.json` are published together. Positions use ECEF X, Y, Z in metres and GPST timestamps. `covarianceM2` lists xx, yy, zz, xy, yz, zx from RTKLIB's rounded standard deviations and signed square roots of cross-covariances. Each solution timestamp must match a unique observation timestamp within 50 ms. Both timestamps are recorded when the solver applies receiver clock corrections. The output preserves unsolved observation epochs and RTKLIB's quality code 5. It records frame realization and antenna reference point as unverified. Existing run directories are protected. Cancellation waits for the worker to stop. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication, and `OUTCOME_UNKNOWN` blocks further calls in that plugin instance pending inspection.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### GPS single-point solution

#### 模型可见内容

`ext.rtklib.submit` returns the approved pair ID, the backend profile, epoch and satellite counts, the first ECEF vector, and references to per-epoch files and a receipt.

#### 令牌影响

The response size stays bounded as the observation file grows. Individual coordinate and covariance records stay in the artifacts.

#### KV 缓存影响

Enabling the bundle adds one declaration. Each invocation appends one bounded tool result to Session history.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 未验证接收机天线标定、参考框架实现和外业精度。
