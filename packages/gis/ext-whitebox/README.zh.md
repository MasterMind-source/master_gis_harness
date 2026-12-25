---
description: "使用 WhiteboxTools Open Core 测量局部栅格极差、预处理高程，或计算汇流累积、坡度、坡向及山体阴影。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-whitebox

[English](README.md) | 中文

## 概述

使用 WhiteboxTools Open Core 测量局部栅格极差、预处理高程，或计算汇流累积、坡度、坡向及山体阴影。

## 目录

- [用法](#usage)
- [选择配方](#choose-a-recipe)
- [配置并运行](#configure-and-run)
- [读回输出](#read-the-output)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件注册 `gis_ext_whitebox.run`，通过 `RangeFilter` 计算各矩形窗口内的最大值减最小值。已验环境为 Fedora 43 x86-64，使用 conda-forge WhiteboxTools Open Core 2.4.0 构建 `py314h7e8cd81_4` 和 GDAL 3.11.5。插件使用 DSH 原生 Session、沙箱策略和子进程服务，

<a id="choose-a-recipe"></a>
## 选择配方

通过 `recipe` 选择 `BreachDepressionsLeastCost`、`FillDepressions`、`D8FlowAccumulation`、`Slope`、`Aspect` 或 `Hillshade`。保留现有请求字段，并在 `params` 中提交有界配方选项。获准的 Open Core 二进制提供这些工具。

参数名称、范围和默认值见[配方定义](src/recipes.json)。内置配方省略 `assetSnapshotDigest` 时使用随包分发的配方集；显式提供时必须匹配该配方集。

使用已安装的 [Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为规范注册表路径。在 `recipePack` 中填写包 ID，在 `recipe` 中填写配方清单文件名去掉扩展名后的部分，并传入精确的 `assetSnapshotDigest`。配方包可收窄已批准操作的内置参数范围并设置默认值。宿主与工作进程在执行前核验同一快照，收据记录所选算法和摘要。

<a id="configure-and-run"></a>
## 配置并运行

将 `backendBinary` 设为 Session 工作区之外已批准 CLI 的规范路径，使用 `backendSha256` 登记哈希。注册前检查实际二进制、Open Core 版本和完整的 `RangeFilter` 参数元数据。隔离后的工具使用一个线程。

将 `workspaceRoot` 设为可写 Session 工作区并创建实际的 `runs` 目录。用 `datasets` 登记输入的相对 `path`、SHA-256 和 `source`。请求传入 `toolName=RangeFilter`、`nodataPolicy=STRICT_VALID_NEIGHBOURHOOD`、已登记的 `input`、分别取 3 或 5 的窗口宽高 `filterX`、`filterY`，以及新目录名 `outputDir`。

接受 EPSG:26918、北向上方形像元的单波段 Float32 GeoTIFF，有效值有限且在 ±10,000,000 内。支持可选的有限 NoData。波段值单位可声明为米或留空。源必须有有效像元。

<a id="read-the-output"></a>
## 读回输出

只有整个窗口均在范围内且有效时才保留局部极差。输出使用 Float32 和 NoData `-16777216`，保留源网格、CRS 及已声明的波段单位。GeoTIFF 与版本 1 JSON 收据读回后原子发布。收据记录原件、后端、网格、窗口、掩膜、预算、哈希及质控。

每次调用使用独立的禁网沙箱。默认输入上限为 8 MiB、262,144 像元，同时允许一次调用，时限默认 25 秒。Worker 使用 1 GiB 地址空间及 128 MiB 临时存储，宿主可见的唯一输出文件上限为 8 MiB。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 矩形邻域极差

#### 模型可见内容

输出网格、窗口、NoData 策略、有效像元数、质控状态和产物引用。

#### Token 影响

工具只返回固定大小的摘要，栅格数据和收据保存为文件。

#### KV Cache 影响

Schema 加入已启用的请求工具，结果摘要进入普通工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 其他 WhiteboxTools 算法、后端构建、CRS、数据类型及平台需独立验证。科学与业务验证为 `UNVERIFIED`。无密钥 SDK 重放使用 `DSH_GIS_WHITEBOX_BACKEND_READY=1`，并通过 `GIS_WHITEBOX_RUNTIME` 指向已验部署目录。 [SDK 重放](../../../snapshots/sdk/gis-ext-whitebox/snapshot.yml)
