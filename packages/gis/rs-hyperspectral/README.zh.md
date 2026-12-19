---
description: "比较相同波长网格上的反射率光谱。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-hyperspectral

[English](README.md) | 中文

## 概述

比较相同波长网格上的反射率光谱。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional Linux bundle in a writable DSH Session workspace. For each approved input, configure an `assets/` JSON path and its SHA-256. Use a `gis-harness/reflectance-library-input@1.0` document with `grid_id`, `sensor`, `product`, `license`, `wavelength_unit` equal to `nm`, and `reflectance_unit` equal to `1`. List shared bands in increasing order using `center_nm`, positive `fwhm_nm`, and a Boolean `bad` flag. Provide a `query` and `references`, each with a distinct `id`, a `label`, `source`, and band-aligned `values`. Use numbers from 0 to 2 for relative reflectance and null for unavailable samples.

Call `spectral.match_angle` with the approved `input`, a `top` count from 1 to 10, and an unused `output` of the form `runs/name.json`. Marked bands and query nulls are removed from all comparisons. At least three bands and a nonzero query must remain. A reference with a null or zero norm on the retained set is excluded and its reason appears in the receipt. Each comparison uses the same retained bands and unweighted spectral angle in radians. Results sort by ascending angle, with exact ties ordered by ID. FWHM records the supplied passband identity.

The `gis-harness/reflectance-angle-receipt@1.0` JSON includes the full ranking, excluded references, selected indexes, source identifiers, approval hash, and execution identity. The tool result provides the top matches and receipt SHA-256. Input is bounded to 4 MiB, 512 bands and 256 references. The receipt needs a local workspace that supports exclusive renames and Linux procfs. `CANCELLED` confirms an operation stopped before publication. `OUTPUT_COMMITTED` supplies the receipt reference if publication wins cancellation. `OUTCOME_UNKNOWN` requires inspection before retry.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

传感器配置提供波长范围、可选的精确波段中心、从 1 开始编号的排除波段和最少共用波段数。提供一对从 1 开始编号的波段，可使用保留波段计算查询光谱的归一化差异指数。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Reflectance spectral angles

#### 模型可见内容

`spectral.match_angle` returns the top reference IDs, angles, retained band and reference counts, and a receipt reference.

#### 令牌影响

Registration adds one fixed declaration. The summary contains up to 10 matches. The full ranking and grid stay in the receipt.

#### KV 缓存影响

The summary appends to Session history. Spectrum values stay in local files and the matching process.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 不对波长重采样，也不校正光谱响应。
