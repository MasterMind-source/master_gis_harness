---
description: "由指定物理反射率计算 McFeeters NDWI。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-spectral

[English](README.md) | 中文

## 概述

由指定物理反射率计算 McFeeters NDWI。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional bundle with the [shared runner](../sandbox-runner/README.zh.md) in a writable Session workspace with an approved asset list. Each asset binds a GeoTIFF under `assets/` or `runs/` and a JSON declaration under `assets/` by path and SHA-256. The `gis-harness/surface-reflectance-input@1.0` declaration binds the same raster path and digest, quantity `SURFACE_REFLECTANCE`, unit `1`, encoding `PHYSICAL_VALUES`, pixel QA `UNVERIFIED`, source, license, sensor, and green/NIR band indices and wavelength ranges in nanometres.

Call `raster.spectral_index` with `input`, `index: NDWI_MCFEETERS`, `formulaVersion: mcfeeters-1996-v1`, distinct one-based `bandMap.green` and `bandMap.nir` values, and a new `output` directory under `runs/`. The roles must match the approved declaration and source band descriptions `green` and `nir`.

Use an internally georeferenced classic GeoTIFF on a north-up projected metre grid. Bands must be Float32 physical values with unit `1` and identity scaling. Embed NoData or an internal GDAL validity mask when needed. Limits are 2048 pixels per axis, 48 MiB per GeoTIFF, and 16 KiB per declaration.

The worker computes `(green - nir) / (green + nir)` in bounded two-dimensional tiles, then writes Float32 `ndwi.tif` on the source grid. An invalid input in either band or an absolute denominator at most 0.000001 produces NaN. Finite signed reflectance participates in the formula. Values outside the nominal input and output intervals are retained and counted. An all-invalid window has null extrema. The host publishes the raster with `summary.json` and a versioned `receipt.json` after tiled readback.

The bundle uses the pinned Fedora 43 GDAL 3.11.5, PROJ 9.6.2, CPython 3.14, and NumPy 2.3.5 runtime. `DECLARATION_INVALID` identifies incomplete or mismatched source history. `UNIT_INVALID` identifies encoded or undeclared values. `CANCELLED` confirms the operation stopped before publication. `OUTCOME_UNKNOWN` requires workspace inspection before retry.

工作进程核对指数和波段的配对关系，并从重新打开的指数栅格统计有限值及超范围值。工具结果和回执中的 `gis.receipt.v2` 核验值绑定沙箱输出扫描计算的主要产物 SHA-256。

<a id="dev-note"></a>
`input`接受工作区相对路径、完整的 `gis_format_decode` 回执或精简的 GeoTIFF 引用。精简引用包含 `artifact_kind: "geotiff"`，并直接提供一组 `path` 和 `sha256`，也可将这组字段放在 `files[0]`。配方在读取前校验文件哈希，并在 `decodedSources` 中记录已核验的引用和解码元数据。现有数据授权和科学输入要求继续适用。部署配置可将沙箱的 `memoryTierGiB` 设为 1、2 或 4，并将 `stagingBytes` 设为正整数。

执行自定义光谱指数时，调用 `gis_extension_run_operator` 并设置 `capability_tag: "rs.spectral"`，以选择唯一匹配的已批准算子。如果已选定该标签下获批的 `extension_id`，则省略 `capability_tag`。通过 `snapshot_id` 固定版本，在 `inputs` 中将别名映射到解码产物路径，在 `params` 中传入算法参数。

## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### McFeeters NDWI

#### 模型可见内容

`raster.spectral_index` returns the named formula, observed range, invalid counts, validation status and references to the index and receipt.

#### 令牌影响

Registration contributes a fixed tool declaration. Results are bounded and raster samples stay in the GeoTIFF.

#### KV 缓存影响

Tool results append to Session history. The isolated worker uses local files.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 只支持该指数和已声明的物理反射率。 This release covers McFeeters NDWI on declared physical reflectance. Other indices, spectral profiles, RGB composites, encoded DN, reprojection, external QA and independent water classification validation are outside the supported scope.

For NDVI, request `index: "ndvi"` with physical Float32 `red` and `nir` bands and matching declaration roles. The optional formula version is `ndvi-v1`. The output `ndvi.tif` preserves the input grid and masks invalid pairs and denominators with magnitude below 1e-6. Decode and mask the source before approving its reflectance declaration.
