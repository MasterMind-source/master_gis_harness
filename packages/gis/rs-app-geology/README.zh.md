---
description: "测量 USGS 参考光谱中 2.2 微米附近的铝羟基吸收特征。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-geology

[English](README.md) | 中文

## 概述

测量 USGS 参考光谱中 2.2 微米附近的铝羟基吸收特征。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-rs-app-geology@0.1.0` registers `geology.swir.aloh_depth`. It measures a local signed 2.2 µm absorption depth on approved USGS Spectral Library v7 mineral reference spectra convolved to the published AVIRIS-Classic 2014 sampling. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1. Set the `gis-rs-app-geology` entry to enabled and supply a canonical absolute `workspaceRoot` and one to 32 `inputs` with `path` and lowercase `sha256`. The scope requires the matching Session workspace with a write policy, an `assets/` directory and an existing `runs/` directory. Keep the original 224-channel `s07_AV14_Wavelengths_in_microns_224_ch_AVIRIS14a.txt` member under `assets/`. The exact wavelength hash and the published filename format identify the input axis.

Supply the approved `input` path and an unused `output` of the form `runs/name`. Two shoulders at zero-based channels 186 and 198 define a linear reflectance continuum. The tool reports signed depth `1 - reflectance / continuum` at channels 192 through 195, and the largest value at the earliest tied channel. A deleted value, or a shoulder below the 0.01 numerical guard, prevents a peak where support is incomplete. Valid zero reflectance remains a measurement. Peak wavelength uses the sampled center, in µm. No wavelength resampling or fitted sub-channel center is performed. [USGS library](https://pubs.usgs.gov/publication/ds1035) · [Continuum removal method](https://pubs.usgs.gov/publication/70013396)

The tool publishes `absorption.json` with the shoulders, continuum and depths, `summary.json` and a versioned `receipt.json` with input and output digests. The 16 KiB per-file bound and 15-second deadline limit the operation. Cancellation waits for worker exit. If publication wins a racing cancellation, the result supplies the committed receipt reference. A worker with uncertain exit or publication blocks subsequent calls.

The tested runtime is Fedora 43 x86-64 with Node 24.18.0, CPython 3.14.5 standard library, bubblewrap and GNU coreutils. Host tools come from system packages. The worker runs offline with private read-only input snapshots. [Python license](https://docs.python.org/3/license.html)

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Al–OH absorption depth

#### 模型可见内容

`geology.swir.aloh_depth` reports the source record, sampled peak wavelength and signed depth, support status and artifact references.

#### 令牌影响

The declaration and bounded summary enter the model context. Full spectral samples and the receipt stay in the workspace.

#### KV 缓存影响

The summary appends to Session history. Enabling or disabling the tool changes the declaration prefix.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅适用于指定波长网格上的实验室参考光谱。
