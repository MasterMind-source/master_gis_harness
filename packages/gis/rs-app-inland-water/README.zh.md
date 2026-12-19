---
description: "从内陆水体高光谱反射率估算点位叶绿素 a 浓度。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-app-inland-water

[English](README.md) | 中文

## 概述

从内陆水体高光谱反射率估算点位叶绿素 a 浓度。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

可将插件配置 `assetRegistryRoot` 指向资产注册表目录。以[内置配置](src/backend-profile.json)为模板安装并激活 `dataset-profile` 资产包。调用时同时传入 `profileId`（不含扩展名的根目录 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这三个字段时使用由摘要固定的内置配置。

配置指定拟合文献、红光与近红外波长以及斜率和截距。声明中的波长和 CSV 的列名须与所选波段对应。 宿主与隔离工作进程在计算前核验同一快照摘要和配置字节。显式选择配置时，原生回执记录 `datasetProfile`。快照缺失或变化、未声明字段、可执行值及不安全路径都会使调用在发布前停止。

Deploy the Linux x86-64 bundle with an absolute `workspaceRoot` and one or more `inputs` entries. Each approval binds `declaration` and `data` files under `assets/` by path and SHA-256. The package uses the native DSH Loader, Session, sandbox policy, tools and local subprocess services. The isolated worker uses CPython 3.14.5 and its standard library without network access.

Use `gis-harness/inland-water-point-rrs-input@1.0` with `format` set to `RRS_POINT_CSV_V1`. Declare `sourceKind` (`IN_SITU_HYPERSPECTRAL_POINT` or `CONTROL`), `sampleSet`, `dataset`, `waterBodyType` (`LAKE` or `RESERVOIR`), `quantity` (`ABOVE_WATER_RRS`), `reflectanceUnit` (`sr-1`), `wavelengthsNm` (`[665,709]`), `qualitySchema` (`BINARY_SUSPECT_FLAGGED`), `license` (`CC-BY-4.0` or `CC0-1.0`), `attribution`, `source`, `originalSha256` and the exact projected `data` reference. Supply UTF-8 CSV with the ordered header `sample_id,rrs_665_sr_inv,rrs_709_sr_inv,suspect,flagged` and up to 4,096 unique sample rows and 1 MiB. Use blanks for missing Rrs or unknown quality and `0` or `1` for quality values.

Call `inland_water.chlorophyll.two_band` with the `input` declaration and a new `runs/<name>` `output`. For eligible point spectra the published Funil hyperspectral fit is `47.3 × Rrs(709)/Rrs(665) − 17.9` in µg/L. Two clear quality flags and positive Rrs at both wavelengths are required. An explicit flag takes precedence over unknown quality, missing Rrs and nonpositive values. Negative fitted concentrations receive a status and a blank estimate. The table records each sample ID, status, eligible ratio and estimated concentration. Numeric outputs use six decimal places with half-even rounding. The summary includes status counts and the min/max of estimated concentrations, or nulls if there are zero estimates. The tool publishes the table, summary and versioned receipt with input and output hashes in a single operation.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Two-band chlorophyll-a estimate

#### 模型可见内容

`inland_water.chlorophyll.two_band` returns the point-sample count, quality breakdown, applicable estimate range and local receipt references.

#### 令牌影响

The tool returns a fixed-size summary for any supported sample set.

#### KV 缓存影响

The arguments and summary enter Session history. The input spectra and row estimates stay in local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 固定的 Funil 拟合仅供探索，跨湖精度尚未验证。
