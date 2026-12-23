---
description: "运行具有限定参数的 QGIS Processing 矢量和栅格配方。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-qgis-processing

[English](README.md) | 中文

## 概述

运行具有限定参数的 QGIS Processing 矢量和栅格配方。

## 目录

- [用法](#usage)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

使用 `gis_ext_qgis_processing.run` 执行[内置配方](src/recipes.json)或 GIS 资产注册表固定快照中的纯数据配方。工具为矢量发布新的 GeoPackage，为栅格发布新的 GeoTIFF。质心可能落在源多边形外，输出要素 ID 也可能变化。

通过[共享执行器](../sandbox-runner/README.zh.md)配置 Python、GDAL 和 `qgis_process`，固定 QGIS 版本及可执行程序的 SHA-256。原生算法禁用 Python 和插件加载。GDAL 配方需要经批准的运行环境提供 QGIS Processing 插件。工作进程回读输出，沙盒随后将其发布到新路径。

<a id="interaction-details"></a>
## 交互说明

提供会话相对输入路径、新输出路径、`algorithmId` 及 `parameters` 中按 QGIS 参数名填写的值。GeoPackage 需要显式指定 `layer`。裁剪和相交配方需要 `overlay` 和 `overlayLayer`。内置配方使用工具结构中公布的摘要。原有包含 `allParts: false` 的五字段质心调用会自动选定该内置摘要。

如需使用配方包，将 `assetRegistryRoot` 配置为注册表规范目录，并提供资产注册表包。调用时同时传入精确的 `assetSnapshotDigest`、`recipeId` 和算法 ID。配方清单声明 `engine: qgis-processing`，可为允许的参数指定默认值与范围。适配器仍会施加自身参数限制，并在 Python 中独立复核选中的配方内容与摘要。

使用[已签名的 Processing 扩展](../../../examples/v9-extensions/qgis-custom-processing/README.zh.md)时，沙盒运行器负责核验快照和撤销状态。在可写工作区外配置 `extensionStoreRoot` 和独立的 Ed25519 公钥 PEM 文件 `extensionPublicKeyPath`，设置 `GIS_SANDBOX_MODE=L1_OCI`。将 `algorithmId` 设为 `qgis_script` 或 `qgis_model`，提供已启用的 `extension_id` 和精确的 `snapshot_id`。宿主在启动前核验签名清单并审计选定的文件。离线工作进程仅从只读载荷中加载该文件，另一个工作进程在发布前通过 OGR 核验输出。回执将 `extension_id`、`snapshot_id`、`manifest_sha256`、`artifact_kind` 和 `artifact_sha256` 与输出元数据关联。

停用的选定快照以 `EXTENSION_NOT_ACTIVE` 拒绝执行。已撤销的选定快照即使处于停用状态，也返回 `EXTENSION_REVOKED`。两种情况下，宿主都保留签名快照的元数据供历史审计。

安装前，宿主可通过[离线试跑](../agent-plugin-creation/README.zh.md)验证仅含固定 `adapter.py` 和一个 `.py` 脚本或 `.model3` 模型的载荷。临时 Ed25519 授权仅适用于私有暂存目录、指定清单和撤销检查点。试跑在断网 OCI 中复用文件审计和独立 OGR 回读，不发布文件，也不启用快照。

两类扩展均接收以米为单位的单个投影 GeoPackage 图层和新的 GeoPackage 路径。UTF-8 扩展文件上限为 256 KiB。脚本使用单个 `QgsProcessingAlgorithm` 类，参数为 `INPUT`、`DISTANCE`（0.001–100000 米）和 `OUTPUT`。模型无需额外参数。导出时使用单输入、单输出的原生算法链，最多含 16 个子算法，送审前移除 QGIS 生成的文档类型声明。允许的导入、方法、子算法和输入绑定见[审计规则](src/audit.py)。

结构化收据包含源文件和结果标识、快照及配方摘要和输出回读检查。拒绝通过原生工具错误路径返回。

水文配方需要沙盒提供 PyQGIS、GDAL Python 和 NumPy，接收使用米制投影、最多 262,144 个像元的 DEM。调用 `hydro:watershed_bundle` 或 `hydro:flow_routing` 时，传入新目录路径。流域包包含填洼 DEM、D8 流向、上游像元计数、流域标签、河段和 JSON 摘要。填洼 DEM 保留输入高程单位和已声明的垂直基准。将 `INCLUDE_OUTLETS` 设为 `true` 可加入出口点。流向配方返回流向、累积量和流域。使用 `hydro:fill_sinks` 生成 GeoTIFF，或使用 `hydro:stream_network` 生成 GeoPackage。

`STREAM_THRESHOLD` 按包含当前河网像元在内的上游像元计数，默认值为 100。流向从正东开始顺时针使用 2 的幂次编码。出口的流向为 0，无数据像元为 255。DEM 边界和无数据区域的边缘允许水流排出输入网格。

目录收据在 `output.files` 下列出每个文件的相对路径、格式、字节数、SHA-256 和回读元数据。沙盒通过一次独占重命名提交全部已核验文件。任一文件核验失败时，目标目录保持不存在。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_qgis_processing.run` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 矢量图层最多包含 10,000 个二维要素。栅格配方接收最多 4,194,304 个像元的北向单波段 GeoTIFF。回读核验针对发布产物。科学有效性仍未经验证。

宿主启用 GIS 路由策略时，执行要求当前原生路由明确绑定该工具，并取得映射目标的独占租约。
