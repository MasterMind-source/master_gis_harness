---
description: "解析并发布 Landsat 8 Collection 2 二级产品的元数据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-products

[English](README.md) | 中文

## 概述

解析并发布 Landsat 8 Collection 2 二级产品的元数据。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional DSH bundle on Linux to register `rs.inspect_landsat_product`. Configure the canonical Session workspace and an allowlist of dataset IDs with MTL JSON paths under `assets/`, SHA-256 digests, source and license. Call the tool with an approved `dataset_ref` and unused `output_name`. The Session workspace must permit writes and contain a real `runs/` directory.

The default profile reads Landsat 8 OLI/TIRS Collection 2 Level-2 L2SP and L2SR, Tier 1 and Tier 2. It checks consistent identity, UTC acquisition and generation timestamps, WRS-2, north-up grids, band roles and Collection 2 scaling. WGS 84 UTM requires an unambiguous hemisphere in the metadata. The Antarctic Polar Stereographic profile requires the declared parameters of EPSG:3031. Grid corners describe pixel centres and grid dimensions come from the MTL. Optional cloud cover preserves percent and represents missing or unassessed values as null. L2SP includes surface-temperature scaling and L2SR declares reflectance only.

Each successful call publishes `runs/<output_name>.json` after local readback. The versioned receipt includes source identity, processing identifiers, seven reflectance bands, applicable surface-temperature metadata, declared QA files and names of unmapped fields. The original metadata remains at its approved reference. Existing receipt names are protected from overwrite. The Linux Host uses Node.js local file access and DSH authorization. GDAL and PROJ are used in independent acceptance to check coordinate interpretation.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

产品配置声明 Landsat 8 或 9、反射率波段编号、用途与波长区间、温度波段及预期定标参数。原始 MTL 字段和所声明文件名须与所选映射一致。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Landsat metadata inspection

#### 模型可见内容

`rs.inspect_landsat_product` receives a registered dataset and returns the product ID, UTC time, CRS, grid, reflectance band roles and scale coefficients, declared temperature availability and receipt reference.

#### 令牌影响

One admitted declaration and a bounded result with seven short band records enter the model context. The original MTL and full receipt stay in workspace files.

#### KV 缓存影响

The tool result appends to Session history. Inspection runs locally without a separate model request.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅读取 JSON 元数据并声明栅格资产，不打开影像。
