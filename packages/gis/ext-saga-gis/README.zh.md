---
description: "使用 SAGA 对已批准的 GeoTIFF 进行平滑、锐化或地形派生。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-saga-gis

[English](README.md) | 中文

## 概述

使用 SAGA 对已批准的 GeoTIFF 进行平滑、锐化或地形派生。

## 目录

- [用法](#usage)
- [选择配方](#choose-a-recipe)
- [配置运行环境](#configure-the-runtime)
- [平滑和读回 GeoTIFF](#smooth-and-read-a-geotiff)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`gis-oci-saga:v7` 镜像只含 `grid_filter`。缺少获批地形模块时，坡度和坡向配方返回 `BACKEND_UNAVAILABLE`。推荐 GRASS 或 GDAL 前先检查可用性。

此可选 Host 插件注册 `gis_ext_saga_gis.run`，运行 SAGA Simple Filter 的 `grid_filter` 工具 0。已验部署为 Fedora 43 x86-64，使用 Debian SAGA `9.8.0+dfsg-1` amd64 产物及 GDAL 3.11.5。插件使用 DSH 原生 Session、沙箱策略和本地子进程服务，

<a id="choose-a-recipe"></a>
## 选择配方

通过 `recipe` 选择 `grid_filter:0:smooth_square`、`grid_filter:0:sharpen_circle`、`ta_morphometry:0:slope` 或 `ta_morphometry:0:aspect`。保留现有请求字段，配方选项通过 `params` 提供。地形配方要求部署已批准的 `tools/libta_morphometry.so`，并在 `recipeBackendHashes.ta_morphometry` 登记其 SHA-256。

参数名称、范围和默认值见[配方定义](src/recipes.json)。内置配方省略 `assetSnapshotDigest` 时使用随包分发的配方集；显式提供时必须匹配该配方集。

使用已安装的 [Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为规范注册表路径。在 `recipePack` 中填写包 ID，在 `recipe` 中填写配方清单文件名去掉扩展名后的部分，并传入精确的 `assetSnapshotDigest`。配方包可收窄已批准操作的内置参数范围并设置默认值。宿主与工作进程在执行前核验同一快照，收据记录所选算法和摘要。

<a id="configure-the-runtime"></a>
## 配置运行环境

将 `backendRoot` 设为 Session 工作区之外由部署方管理的规范目录。通过 `backendHashes` 固定其中三个普通文件的 SHA-256。键 `binary` 对应 `bin/saga_cmd`，`api` 对应 `lib/libsaga_api.so.9`，`module` 对应 `tools/libgrid_filter.so`。注册前检查实际版本、滤波模块参数，以及 GeoTIFF 和 SAGA 驱动。部署提供独立后端，插件发行包提供适配器。在 `L1_OCI` 下，`gis-oci-saga:v7` 通过私有加载器运行镜像内经过相同哈希校验的三个文件。

将 `workspaceRoot` 设为可写 Session 工作区并创建实际的 `runs` 目录。通过 `datasets` 登记授权栅格的 Session 相对 `path`、SHA-256 与来源 `source`。

<a id="smooth-and-read-a-geotiff"></a>
## 平滑和读回 GeoTIFF

请求包含 `algorithmId=grid_filter:0:smooth_circle`、`nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`、已登记的 `input`、1 到 5 个像元的 `radiusCells` 和新的 `outputDir`。输入为米制 EPSG:26918 的北向上方形像元、单波段 Float32 GeoTIFF，有效值有限且在 ±10,000,000 以内，可声明有限的 NoData 值。源波段值单位可声明为米或留空。

SAGA 计算无权重圆形算术均值。适配器只保留圆窗内全部样本都在范围内且有效的像元，边缘及缺样窗口写为 NoData `-16777216`。原生中间栅格保留平面网格；适配器核对 SAGA 网格后在导出的 GeoTIFF 中恢复已检验的源 CRS。Float32 GeoTIFF 与版本 1 收据经读回后一起发布。收据包含运行时哈希、源身份、半径、网格、输出哈希、质控和资源上限。

同一时间运行一次禁网调用。默认输入 8 MiB、262,144 个像元，截止时间 25 秒。沙箱内临时存储上限为 128 MiB，地址空间为 1 GiB，宿主可见的唯一输出文件上限为 8 MiB。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 圆形均值

#### 模型可见内容

源网格、半径、策略、有效像元数、质控状态以及产物引用。

#### Token 影响

工具结果仅含固定大小摘要。栅格样本与详细收据保存为文件。

#### KV Cache 影响

Schema 加入已启用的请求工具集合。摘要进入普通工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 其他算法、CRS、远程数据和平台需独立验证。适配器要求已批准的本地 CLI 运行时。科学与业务验证为 `UNVERIFIED`。无密钥 SDK 重放使用 `DSH_GIS_SAGA_BACKEND_READY=1`，并通过 `GIS_SAGA_RUNTIME` 指向已验部署目录。 [SDK 重放](../../../snapshots/sdk/gis-ext-saga-gis/snapshot.yml)
