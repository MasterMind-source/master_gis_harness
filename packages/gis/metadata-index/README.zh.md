---
description: "在会话权限和资源预算内检索 GIS 元数据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-metadata-index

[English](README.md) | 中文

## 概述

在会话权限和资源预算内检索 GIS 元数据。

## 目录

- [用法](#usage)
- [宿主配置](#host-setup)
- [查询与语义](#query-and-semantics)
- [验证](#verification)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

使用索引查询当前 Session 已获授权的数据源元数据。

内存索引从现有 Host 服务采集有资源上限的观测记录，并通过 `gis_metadata_index.query` 提供只读查询。

<a id="host-setup"></a>
## 宿主配置

先挂载原生工具和执行器服务，再通过显式 `Config` 挂载本插件。`workspaceRoot` 必须为绝对路径。提供实时的 `authorize(scope, relativePathOrNull)` 回调，传入 null 时检查 Session 权限，传入路径时检查对该数据源的当前权限。Session ID、工作区 URI、文件名和源文件版本均不能作为授权凭据。该回调属于受信任的部署代码，必须根据原生 Host 状态判定权限、及时完成并响应取消。

将 `preview` 绑定到现有的 `gisDataPreview` 服务。将 `validator` 设为 `{ service: ctx.gisSchemaClean, deployment }`，其中 `deployment` 必须是受信任的 Host 挂载该 schema-clean 实例时使用的同一个冻结配置对象。在挂载任一服务前冻结该对象。限额必须来自该对象，不能从模型输入、结果收据、其他配置档或推测的默认值重建。Host 负责核对这项绑定并提供 `authorize`。冻结对象可防止配置变化，服务和调用方声明的可信度仍由 Host 核验。生产者不提供单次请求的要素预算，也没有可核验的配置读取接口。Host 无法确认绑定时必须省略此适配器，对应调用返回 `NOT_IMPLEMENTED`。

采集校验元数据时，索引在调用 `schemaValidate` 前检查部署是否使用相同的工作区根目录，并要求 `maxFeatures`、`maxFields` 和 `maxFileBytes` 均为正安全整数，上限依次为 2000、128 和 16 MiB。配置缺失、可变或不兼容时返回 `NOT_IMPLEMENTED`，也不会回退到全量扫描。随附的 schema-clean 配置允许 100000 个要素，超出索引采集上限。生产者根据自身配置在遍历前拒绝过大的图层，仅限制输出大小无法限制这部分工作。索引在调用预览或校验服务前后分别限制源文件读取量并计算摘要。

Host 调用 `ctx.gisMetadataIndex.refreshPreview(path, execution)` 或 `refreshValidation(path, layer, execution)`，并提供原生 Session 身份、工作区根目录与取消信号。采集方法直接调用生产者，接口不接收调用方提供的元数据、收据、可信标记或任意 GIS SQL。这些方法仅供部署方调用。Host 必须通过代码挂载插件以传入回调，本包没有供 Loader 在运行时使用的 `Config` 模式。整合包补丁添加一条默认停用的配置，启用前仍须提供授权回调和可信的生产者适配器。

预算必须为正整数，包括 `maxRecords`（最多 10000）、`maxIndexBytes`、`maxRecordBytes`、`maxSessions`（最多 1000）、`maxSessionOperations`、`maxSessionHashBytes`、`maxSourceBytes`（最多 16 MiB）、`maxQueryHashBytes` 和 `timeoutMs`。小型部署可设置为 32 条记录、1 MiB 索引、单条记录 64 KiB、16 个 Session、每个 Session 200 次操作、每个 Session 累计哈希读取量 1 GiB、单个数据源 1 MiB、单次查询哈希读取量 32 MiB 和 30000 毫秒时限。超过上限的预览或校验数据源会被拒绝，生产者自身的限制依然生效。Session 和单次查询的字节预算按实际读取量扣减，包含失败和校验后读取的字节。每次读取受源文件大小、单源上限和两项剩余预算约束。索引保存在内存中，插件卸载时清除 Session 预算。

主机可通过 `Config.scientific` 注册离线科学头扫描，将 `readDirectory` 绑定到同一个 `WorkspaceDirectoryReader.read` 实例，并配置兼容 Docker 的本地客户端、Unix socket、离线科学镜像、编解码器、栅格运行时和读取次数、字节数、坐标、成员、深度、解压及内存预算。SELinux 主机可用 `selinuxLevel` 绑定已授权的只读挂载标签。

Linux 上的 GIS 预设通过 `Config.bundledScientific` 绑定随包安装的解码器和工作区目录读取器。挂载文件要求特定标签时设置 `GIS_SCI_SELINUX_LEVEL`。用 `agentPresets.serviceFor(agent, 'gisMetadataIndex')` 获取句柄。每次操作核验当前 Agent、会话和工作区，其他 Agent 发起的调用或挂载已释放后的调用会被拒绝。

`refreshScientific(path, execution)` 读取 NetCDF、HDF5 和 Zarr 的变量、维度、CRS 和坐标范围。时间范围保留 CF 数值、单位和日历。已知 CRS 的空间范围使用 CRS 单位。超过坐标预算时范围为 `unknown`。沙箱执行器以只读方式挂载已授权的数据源，即使是大型稀疏文件也只在预算内读取文件头。内置配置通过 `workspaceFiles.stat` 核验普通文件，并逐一确认 Zarr 目录解析后仍在当前会话工作区内。仅允许 `.zgroup`、`.zarray`、`.zattrs` 和 `.zmetadata` 这四种 Zarr 元数据文件使用隐藏名称，其他隐藏路径均被拒绝。Zarr 清单的成员数量、路径深度、存储字节数和解压字节数都有上限。对于 GeoParquet（`.geoparquet` 或 `.parquet`），有界页脚检查报告主几何列、声明的坐标参考系和范围、要素数及属性字段定义。

`discoverScientific` 和 `refreshScientific().discovery` 返回工作区相对路径、字节数和状态版本。Zarr 成员列表按存储内相对路径排序。查询使用状态观察复查科学记录，科学记录的 `sourceHash` 为 null。审批方须在 SQLite 写事务外计算并验证完整文件摘要或 Zarr 规范清单根摘要。

<a id="query-and-semantics"></a>
## 查询与语义

工具根据原生 Session 确定查询范围。可选筛选字段 `text`、`format`、`crs`、`fieldName` 和 `geometryType` 最多各 128 个字符。`limit` 取值 1–100，默认 50，游标最多 512 字节。字段和几何筛选只匹配已记录的事实。结果按相对路径和当前范围内的记录 ID 排序。返回记录包含 `recordId`、`indexedAt`、数据源身份字段、格式、图层、明确的覆盖范围及生产者身份。

预览采集保留生产者报告的要素数、范围、CRS、栅格尺寸和波段数。GeoTIFF 声明的垂直基准通过 `raster.verticalDatum` 返回。缩略图的有限值范围明确标记为**采样所得**，只代表样本。缺失的字段、几何类型、栅格数据类型、地理变换和未知的 NoData 含义均会明确标示。结构校验为单个具名图层提供有范围限制的精确计数、字段、CRS 和几何类型，地理范围仍为未知。在同一数据源 SHA-256 和 Session 范围内，每条路径最多保存一条预览和八条按图层记录的校验结果，并按方法和图层去重。合并视图保留预览报告的范围和全部已校验图层字段，总计最多八个图层。文件字节变化后丢弃旧观测。刷新失败、精确计数冲突、格式或数据源不匹配，或超出合并视图的字节数或记录数预算时，索引隐藏旧记录并停止发布。

每个 `projections` 条目都记录自己的数据源摘要、路径、图层、事实和生产者。合并记录的生产者归属按证据保留：范围和栅格信息来自预览，具名图层的字段和发现来自相应的校验。预览刷新不能覆盖同一摘要下保留的失败校验。`validation.validationStatus` 保留生产者实际返回的 `passed` 或 `failed`，并附带有上限的字段问题、几何问题、规则失败计数，以及白名单内的问题类型。计数只涵盖生产者报告的问题，几何问题本身也受上游报告上限约束。结果省略原始诊断、要素标识符、属性值和私有路径。即使结构校验通过，`scienceStatus` 也始终为 `UNVERIFIED`。

预览生产者及其后端的版本未知，校验生产者的版本来自其结果。采集方式标记为 `direct-host-service`，校验调用 ID 仅供 Host 关联。预览会保留摘要相符的上游源调用 ID 和质检信息，缺失时返回 null。这些 ID 仅用于追溯，无法授予权限，也无法证明采集本身是一次持久化的工具调用。单条记录和索引的字节预算同时计入合并事实和保留的各项观测，来源历史同样受内存和输出预算约束。

查询会重新核验源文件权限，无需解码文件格式。预览和校验记录通过有预算上限的字节检查确认文件身份。缺失、内容已变更、授权已撤销、涉及符号链接或存在活动日志的源记录均会在返回前移除。当前实现读取已打开文件前须通过 Linux 的 `/proc/self/fd` 验证身份，其他平台返回 `NOT_IMPLEMENTED`。SHA-256 用于标识文件内容，访问权限须另外核验。分页使用签名的不透明游标，绑定查询范围、筛选条件、上限和索引修订号。索引发生变动后，已有游标会报 `STALE_CURSOR`。游标遭篡改或查询范围、筛选条件不匹配时返回 `INVALID_CURSOR`。同一插件实例共用修订号，另一个 Session 的变动可能使游标失效，但不会泄露其记录。超出哈希预算时查询失败，不返回部分通过验证的页面。最后一次检查后，权限或文件内容仍可能变化，查询不为外部文件和授权方提供跨服务事务。

索引器已有操作在执行或科学文件头扫描无法预留资源时，调用返回 `BUSY`。取消或卸载时，索引传递取消信号，等待可信生产者结束并停止发布。适配器必须配合取消，索引无法强制终止恶意回调。错误使用稳定、脱敏的 `GIS_METADATA_INDEX:*` 代码。索引只读访问源文件，解析与沙箱仍由现有生产者服务负责。单条记录与索引的字节预算包括保留的身份和时间戳外层字段，并为序列化预留少量空间。

<a id="verification"></a>
## 验证

在安装 GDAL/OGR 和 Pillow 的环境中运行 `python -B -m pytest -p no:cacheprovider -q packages/gis/metadata-index/tests`。从包目录运行 `python test-isolated.py --host <built-host> --output <output-directory> --python <python-path>` 可检查打包插件。

公开样本包括 GDAL 的 `byte.tif` 和 Natural Earth 与 QGIS 的 GeoJSON。样本来源、许可和 SHA-256 摘要随样本记录。

<a id="interaction-details"></a>
## 交互说明

查询工具的参数和说明占用固定的令牌开销。每次最多返回 100 条元数据记录，序列化输出也受记录和索引预算约束。按生产者分别记录的观测可能重复部分事实，增加令牌用量。缩小筛选范围和页大小可减少开销。游标绑定筛选条件和页大小，同一快照内未改变的查询前缀保持稳定。`indexedAt` 在刷新前保持不变，索引变动会改变快照 ID 和游标，影响可复用的 KV 缓存前缀。元数据采集由 Host 发起，模型无法通过工具声明可信的来源历史。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

package.json 中的工作流声明将只读查询限定在已授权的 Session 元数据范围内。查询使用已记录且受限制的投影作为证据。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_metadata_index.query` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- GeoPackage 预览上限为 2,000 个要素、40,000 个顶点和 8 个图层。要素分页、大图层检查和全局栅格统计返回 `NOT_IMPLEMENTED`。索引记录保存在内存中，重启后须重新构建。包测试覆盖 Linux。完整的 Loader 和配置档组合、通过 PluginManager 与注册表安装、以及完整的 Host 集成均需在部署环境中验证。启用默认停用的整合包条目前，部署方必须提供实时 Session 授权及能配合取消的生产者服务。
