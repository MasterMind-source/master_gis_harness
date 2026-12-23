---
description: "使用 Orfeo ToolBox 提取 Sobel 边缘、执行有界波段运算，或分割已批准的栅格。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-otb

[English](README.md) | 中文

## 概述

使用 Orfeo ToolBox 提取 Sobel 边缘、执行有界波段运算，或分割已批准的栅格。

## 目录

- [用法](#usage)
- [选择配方](#choose-a-recipe)
- [配置与调用](#configure-and-call)
- [读回输出](#read-the-output)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件注册 `gis_ext_otb.run`，通过 `EdgeExtraction` 对第 1 波段计算 Sobel 边缘幅值。已验部署为 Fedora 43 x86-64 上的 OTB 10.0.0 Linux RedHat 上游构建，输入检查和输出读回使用 GDAL 3.11.5。插件使用 DSH 原生 Session、子进程和沙箱服务，

<a id="choose-a-recipe"></a>
## 选择配方

通过 `recipe` 选择 `BandMath-clamp-negative`、`BandMath-scale` 或 `Segmentation-meanshift-raster`。保留现有请求字段，配方选项通过 `params` 提供。启用额外应用时，在 `recipeBackendHashes` 中登记应用模块和额外共享库的 SHA-256，键使用相对于 `backendRoot` 的路径。

参数名称、范围和默认值见[配方定义](src/recipes.json)。内置配方省略 `assetSnapshotDigest` 时使用随包分发的配方集；显式提供时必须匹配该配方集。

使用已安装的 [Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为规范注册表路径。在 `recipePack` 中填写包 ID，在 `recipe` 中填写配方清单文件名去掉扩展名后的部分，并传入精确的 `assetSnapshotDigest`。配方包可收窄已批准操作的内置参数范围并设置默认值。宿主与工作进程在执行前核验同一快照，收据记录所选算法和摘要。

<a id="configure-and-call"></a>
## 配置与调用

将 `backendRoot` 设为可写 Session 工作区之外、已核准的规范绝对路径。按 `lib/backend-files.json` 中的相对路径和 SHA-256 部署 OTB 启动器、应用、库和 PROJ 数据。仅用 Sobel 时可省略 `recipeBackendHashes` 或留空。注册前校验所挂载文件与应用帮助，调用时重新校验文件。

创建可写 `workspaceRoot` 和其中的 `runs` 目录。用 `datasets` 登记每份授权输入的相对 `path`、SHA-256 和 `source`。传入 `applicationId=EdgeExtraction`、已登记的 `input`、新目录名 `outputDir`、取 32 或 64 的 `memoryMb` 及 `nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`。

输入为 EPSG:26918、北向上方形网格的单波段 Float32 GeoTIFF。有效值有限且在 ±10,000,000 内，可带有限的 NoData，波段单位可为米或留空。Sobel 幅值使用 3×3 像元核，无物理间距换算。邻域中含缺失或越界像元时掩膜该位置。Float32 输出保留网格、CRS 和原波段单位，以 `-16777216` 表示 NoData。

<a id="read-the-output"></a>
## 读回输出

`filtered.tif` 和版本 1 收据读回复核后在新目录中发布。收据记录输入、后端、参数、输出哈希、处理预算和实测 OTB 峰值 RSS。

每次调用在禁网环境使用一个管线线程。默认预算为 8 MiB 输入、262,144 像元、25 秒时限和单并发。系统限制为 1 GiB 地址空间、20 CPU 秒、128 MiB 临时存储和 8 MiB 单文件。OTB 流式处理的内存参数另行传入。

<a id="interaction-details"></a>
## 交互说明

### Sobel 边缘

#### 模型可见内容

网格、流式处理预算、NoData 策略、有效像元计数、质控状态、收据和产物引用。

#### Token 影响

工具返回有界摘要，栅格和收据保存为文件。

#### KV Cache 影响

Schema 加入已启用的请求工具，结果摘要进入普通工具调用历史。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_otb.run` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 其他应用、平台、输入 CRS 和栅格格式需单独验收。科学与业务适用性待验证。无密钥 SDK 重放使用 `DSH_GIS_OTB_BACKEND_READY=1`，用 `GIS_OTB_RUNTIME` 指向已验部署目录。 [SDK 重放](../../../snapshots/sdk/gis-ext-otb/snapshot.yml)
