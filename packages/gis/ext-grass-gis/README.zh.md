---
description: "使用 GRASS 过滤已批准的 GeoTIFF，或在其原网格上计算坡度、坡向和汇流累积。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-grass-gis

[English](README.md) | 中文

## 概述

使用 GRASS 过滤已批准的 GeoTIFF，或在其原网格上计算坡度、坡向和汇流累积。

## 目录

- [用法](#usage)
- [选择配方](#choose-a-recipe)
- [部署配置](#set-up-a-deployment)
- [运行和读回网格](#run-and-read-back-a-grid)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件通过 `gis_ext_grass_gis.run` 提供固定的 `r.neighbors` 中值滤波。已验部署为 Fedora 43 x86-64、GRASS 8.4.1 和 GDAL 3.11.5。插件使用 DSH 原生 Session、沙箱策略及子进程服务，

<a id="choose-a-recipe"></a>
## 选择配方

通过 `recipe` 选择 `r.slope.aspect.slope`、`r.slope.aspect.aspect`、`r.watershed.accumulation` 或 `r.mapcalc-safe-preset`。地图代数预设将负值截为零。输入网格和输出目录沿用现有请求字段。启用额外 GRASS 模块时，在 `recipeBackendHashes` 中以可执行文件名登记已批准的哈希。

参数名称、范围和默认值见[配方定义](src/recipes.json)。内置配方省略 `assetSnapshotDigest` 时使用随包分发的配方集；显式提供时必须匹配该配方集。

使用已安装的 [Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为规范注册表路径。在 `recipePack` 中填写包 ID，在 `recipe` 中填写配方清单文件名去掉扩展名后的部分，并传入精确的 `assetSnapshotDigest`。配方包可收窄已批准操作的内置参数范围并设置默认值。宿主与工作进程在执行前核验同一快照，收据记录所选算法和摘要。

<a id="set-up-a-deployment"></a>
## 部署配置

将 `workspaceRoot` 设为可写 Session 工作区，并创建实际的 `runs` 目录。用 `datasets` 登记栅格相对 `path`、SHA-256 和来源。通过 `backendHashes` 核准 `/usr/bin/grass` 和 `/usr/lib64/grass84/bin` 下的模块哈希。配置键 `grass` 对应启动器，`region`、`projection`、`environment`、`import`、`neighbors`、`export` 分别对应 `g.region`、`g.proj`、`g.gisenv`、`r.in.gdal`、`r.neighbors`、`r.out.gdal`。

<a id="run-and-read-back-a-grid"></a>
## 运行和读回网格

传入 `moduleId=r.neighbors`、已登记的 `input` 路径、显式 `region` 及新目录名 `outputDir`。Region 包含 EPSG:26918、东西南北边界和行列数，并须与原栅格网格及范围一致。输入为北向上的方形网格、单波段 Float32 GeoTIFF，可带有限的 NoData 值。源值单位可声明为米或留空。

算法计算 3×3 方形窗口中的无权重中值。边缘只取范围内的有效样本，忽略 NoData。窗口没有有效样本时输出 NoData。输出沿用输入网格和已声明的值单位，采用 Float64，NoData 为 `-1e30`。返回值定位 `filtered.tif` 和版本 1 的 `receipt.json`。收据包含源和输出哈希、区域、资源上限、进程退出与工程质控。

每次调用使用单独的临时 GRASS 工程，后端禁网。默认上限为 8 MiB、262,144 个像元和 25 秒。每次调用的临时文件系统上限为 128 MiB，进程地址空间上限为 1 GiB。产物经读回核验后原子发布到新目录。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 固定邻域中值

#### 模型可见内容

模块名、原网格、有效像元数、质控状态、栅格与收据引用。

#### Token 影响

结果包含固定大小的摘要，栅格与详细证据保存为文件。

#### KV Cache 影响

Schema 加入已启用的请求工具集合。结果摘要进入普通工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 所有配方均使用已批准的 GeoTIFF 和 CRS 配置。更多 GRASS 模块、CRS、远端执行和平台需单独验证。发行包调用系统安装的 GRASS 和 GDAL。科学及业务验证为 `UNVERIFIED`。在已验部署中设置 `DSH_GIS_GRASS_BACKEND_READY=1` 可运行无密钥 SDK 重放。 [SDK 重放](../../../snapshots/sdk/gis-ext-grass-gis/snapshot.yml)
