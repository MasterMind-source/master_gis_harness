---
description: "配置 GIS 工作台，检查第一批数据，审阅成图，并在输入损坏或审批失效时恢复作业。"
---

# GIS 快速入门、开箱配置与创造模式

[English](operations.md) | 中文

<a id="what-problems-it-solves"></a>

使用 GIS 工作台检查输入、转换矢量坐标、审阅地图，并在生成交付成果前审批工作流。

**目录**

- [前提条件与安装包](#choose-and-verify-packs)
- [安装与初始配置](#set-up-the-workbench)
- [数据检查与坐标转换](#ask-the-ai-directly)
- [地图选区与附图审阅](#review-map-inputs)
- [工作流审批与成果核验](#use-the-workbench-and-review-approvals)
- [扩展与数据资产管理](#manage-extensions-and-assets)
- [故障排查](#recover-from-common-errors)
- [已知限制](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## 前提条件与安装包

准备 Node.js 24.9 及以上版本，以及带 SQLite 的 Python 3.13 及以上版本。Linux 使用 Native 时需准备 Bubblewrap 和所需 GIS 库，使用 OCI 时需准备可用的容器引擎和所需 Linux 镜像。Windows 和 macOS 使用 OCI。[发行版安装](../../scripts/gis-pack/README.zh.md) · [启动器宿主环境配置](../../apps/gis-launcher-desktop/README.zh.md#host-setup)

<a id="activate-domain-tools"></a>

### 选择签名整合包

| 任务 | 签名整合包文件 | 数据与环境 |
| --- | --- | --- |
| 检查输入、转换坐标或审阅选区 | `gis-pack-foundation.dspack` | 纽约纠偏示例使用 NYC Open Data 地块和哈德逊河一带的高程数据，采用 NAD83 / UTM 18 北带（`EPSG:26918`）。保留经核实的地块原件和完整高程备份。 |
| 制作入门地块地图 | `gis-pack-scenario-parcel-map.dspack`，引用矢量数据包和专业制图包 | 入门样例提供合成的入口点、洪水面和数字高程模型（DEM），采用 `EPSG:32654`。准备可用且支持中文字形的 PyQGIS/GDAL 渲染环境，并备好渲染图供审阅。 |
| 附加地图或属性表中的要素 | `gis-pack-foundation.dspack`，启用矢量预览 | 将 OpenStreetMap 中都江堰经映秀至汶川的居民点整理为 `EPSG:32648` 的 GeoPackage。 |

[入门样例与制图输入](../../packages/gis/map-production/README.zh.md) · [川西与纽约矢量分析](vector-analytics.zh.md)

<a id="set-up-the-workbench"></a>

## 安装与初始配置

使用单独取得的可信启动器安装签名发行版。完成四步配置向导。

1. 在**策略与预算**中填写已安装的版本目录、模型 ID `deepseek-flash`、模型费率和可选的共享用量上限。
2. 在**模型凭据**中使用系统凭据库。保存后运行离线检查。单独的连接探测会发送计费请求。
3. 在**工作区**中新建实例并选择运行方式。在实例工作区或其可见子目录开启会话，将输入和输出留在该工作区内。
4. 在**场景预设**中选包。在**环境体检**中解决必需项的报错并重新检查，再选择**保存并验签**，然后选择**启动工作台**。[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)

**预期结果。** Web 工作台打开已配置的工作区，并选中 Flash。

![已配置且选中 Flash 的 Web 工作区](../assets/showcase/workspace.png)

<a id="ask-the-ai-directly"></a>

## 数据检查与坐标转换

1. 将入口点、洪水面和 DEM 放入工作区。分开存放原件和成果。
2. 检查每个文件的坐标参考系（CRS）。仅做只读排查时，要求助手先检查，暂缓写入。坐标系标注有疑问时，先向数据提供方核实再转换。单个输入检查失败时，报告失败并继续可独立完成的检查。
3. 参考下方模板发送指令。转换前审阅所需的审批。[工作流审批](#use-the-workbench-and-review-approvals)
4. 用独立读取工具重新打开成果。检查 CRS、要素数、几何有效性及关键字段是否有值，包括中文属性值。

> 检查入口点、洪水面和 DEM 的坐标参考系。将两个矢量图层分别另存为 `EPSG:4326`，并报告输出路径。

**预期结果。** 使用入门样例时，两份 `EPSG:4326` 副本分别包含 3 个有效入口点和 1 个有效洪水面，中文属性值保留。

<a id="review-map-inputs"></a>

## 地图选区与附图审阅

1. 在地图预览中点选要素，或在属性表中选中对应行。点击**添加选择到对话**，发送前核对草稿中的附件名称。
2. 请助手识别选中的记录。使用映秀示例时，核对回复是否将映秀识别为镇。
3. 打开渲染地图，将图片附到消息中并请求目视检查。对照图中可见内容核对回复。

> 检查预览图中入口名称是否清晰，有无缺字或遮挡。按预定显示尺寸检查标题、图例和配色。

**预期结果。** 回复应针对所附图片。入门预览图中，检查比例尺和页脚附近的缺字，以及压在橙色洪水边界上的入口名称。

![入门地图附图的审阅结果](../assets/manual/map-vision-review.png)

![选中的地图要素及针对附件记录的回复](../assets/manual/map-feature-selection.png)

<a id="use-the-workbench-and-review-approvals"></a>

## 工作流审批与成果核验

### 审阅审批卡

1. 核对工作流步骤、输入与参数、固定资产版本和资源预算四项摘要，再核对运行修订号和执行租约代次。
2. 确认当前运行后选择**允许**，要停止则选择**拒绝**。拒绝后如需继续，先请求新的确认卡，再审阅并批准。[工作流审批](workflows.zh.md)
3. 在结果卡查看状态、输入输出路径、CRS、跳过的检查和错误。在简体中文界面展开**原始参数与输出**，查看原始参数和结果。

**预期结果。** 拒绝入口点转换后，任务保持待审批状态且不写入成果。重新审批通过后，转换可以运行并生成可重新打开的 GeoPackage。

<a id="execute-and-deliver"></a>

### 核验交付成果

1. 用 GIS 读取工具重新打开 GeoPackage。对照原件核对要素数、CRS、几何和关键属性。
2. 按预定打印或显示尺寸检查地图。核对标题、图例、字体和裁切。
3. 交付 ZIP 时，打开包内文件并对照随附清单核对校验值。[交付格式与记录](../../packages/gis/delivery-export/README.zh.md)

**预期结果。** 交付文件可独立打开，并与已审阅的数据及清单一致。

<a id="manage-extensions-and-assets"></a>

## 扩展与数据资产管理

<a id="approve-and-activate-extensions"></a>

### 创作、审批并管理本地扩展

1. 为 `gis-pack-geoai-dev.dspack` 使用单独的可信开发发行版，并在验签和启动时分别授权。宿主会为该实例初始化独立的 `0700` 密钥目录（仅含单个 `0600` Ed25519 私钥）、独立公钥、快照存储和撤销日志，并将同一信任配置接入插件激活、自定义读取器及可选的 QGIS 后台处理。组合限制见[已知限制](#boundaries-and-advanced-tips)。
2. 让助手编写 Python 算子、自定义编解码器或 QGIS 脚本与模型（`gis_extension_author`）。宿主在隔离进程中执行静态审计与离线试跑；对可恢复错误同轮最多允许自修复一次，遇到清理、信任、撤销、安全发现或审计截断立即停止。
3. 核对单次绑定审批卡（**允许一次**），确认宿主 OS 审核主体、会话、轮次、调用和候选摘要。批准后宿主复核授权与摘要，再执行本地签名并挂载。
4. 在同一实例开启新会话，不注入快照线索，直接通过 `gis_discover_capabilities` 与 `gis_extension_run_operator` 验证自动发现和执行，并独立读回成果文件。日常管理通过 `gis_extension_manage`（`status`、`setEnabled`、`rollback` 及带 `expectedSnapshotId` 的锁内 `revoke`）完成。[扩展审核与启用](../../packages/gis/agent-plugin-creation/README.zh.md)

> 请在工作台里找出刚安装的本地 GIS 扩展，用它处理工作区里的 `data/sichuan-stations.csv`。把统计 JSON 保存到新的输出目录，并报告各类站点数。

**预期结果。** 新挂载的快照在新会话中被自动发现并产出已核验结果（实测示例统计全部 843 条四川站点，涵盖五类）。在活动选择锁内撤销后，再次尝试执行返回 `EXTENSION_REVOKED` 且不写入新文件。

![本地 Python GIS 扩展试跑通过、发布状态与快照摘要](../assets/manual/extension-creation-publish.png)

<a id="pin-hot-plug-assets"></a>

### 固定已批准的数据资产

使用资产快照固定已批准的样式和规则数据，以便后续运行使用相同版本。单独审核可执行扩展。[固定资产快照](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| GeoTIFF 打不开 | 文件可能被截断。 | 先以只读方式尝试打开。向数据提供方取得完整备份并重新打开。 |
| 地块位置偏移 | CRS 标注可能与坐标值不符。纽约示例中，文件标注为经纬度，存储的却是以米计的坐标，X 约为 580,000，Y 约为 4,510,000。 | 只读检查 CRS 标注。取得原件，向数据提供方核实 CRS 后再转换。 |
| 拒绝后任务保持待审批 | 操作者拒绝了运行。 | 请求新的确认卡，核对后选择**允许**，将任务加入队列。确认任务已排队后等待结果。 |
| 审批与当前运行不匹配 | 输入已变更。DEM 中一个像元的修改也可使审批失效。 | 刷新任务并核对新摘要，再重新审批。下一次运行会重算受影响的部分，并复用未受影响的成果。 |
| 附加选区已过期 | 草稿包含已过期的地图或属性表选区。 | 移除旧附件，重新选择要素并附到新消息。[选区恢复](vector-analytics.zh.md#recover-from-common-errors) |
| 就绪状态过期或未知 | 当前环境缺少有效的就绪检查结果。 | 在启动器中运行**环境体检**。 |
| `EXTENSION_REVOKED` 或扩展存储缺失 | 快照已在活动选择锁内撤销，或配置的扩展存储根目录不可用（归为 `unknown`）。 | 确认撤销状态或恢复存储目录；缺失存储根目录不会误触发创建模式。需先审核并批准替代快照后再运行。 |
| 签名前归档与构建不一致 | 暂存的 `.dspack` 归档与当前构建的 `lib/` 文件不匹配。 | 使用带 `--check-runtime` 的签名工具做纯数据比对（不执行任何未签名代码），按报错包名与文件重新暂存后再签名。 |
| 重型栅格等待或无法启动 | 可用内存不足，或已有独占租约。 | 核对[内存和并发要求](#boundaries-and-advanced-tips)，等待当前独占租约释放。 |

### 恢复纽约地形和地块数据

1. 只读排查 `terrain.tif` 和 `parcels.gpkg`。检查 TIFF 能否打开，并核对地块坐标值与标注的 CRS 是否一致。
2. 取得 `backup.tif` 和 `original.gpkg`。向数据提供方确认两者均为 `EPSG:26918`。
3. 转换已核实的地块原件，然后用 GDAL/OGR 打开地形备份和地块成果。保留已核实的原件。

> 核对 `backup.tif` 和 `original.gpkg` 的坐标参考系，将地块转换为 `EPSG:4326` 并保存为 `runs/parcels_wgs84.gpkg`。报告栅格行列数和地块数量。

**预期结果。** 地形备份为 241 列、244 行。成果 GeoPackage 包含 799 个已转换坐标的地块，全部属性保留。

![地形与地块数据恢复及纠正后的地图](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## 已知限制

- **技能可用范围。** 技能目录共 27 项。20 个整合包中，模型可见的 skill（技能）去重后共有 13 项。其余包括 `gis-environment-diagnosis` 等仅供操作者使用的技能、延后提供的技能及受策略限制的技能。
- **重型栅格。** 为作业进程分配 6 GiB 内存，另预留 1 GiB 可用内存。低于该要求时，系统拒绝启动重型作业。独占租约生效期间会阻止并发作业。
- **开发包。** 即使已取得开发授权，`gis-pack-geoai-dev.dspack` 也不能与 `gis-pack-workbench-all.dspack` 同时选用。
- **遥感与云访问。** 15 个延后提供的遥感领域缺少执行与独立读回证据。目录包含 Google Earth Engine 和 OGC Processes/WPS 两个云连接器。两者均未随本地发行包提供，需要单独授权和配置服务，在旗舰配置中也缺少已核验的执行结果。Microsoft Planetary Computer 未列入目录。授权仅覆盖本地处理时，使用本地影像。[影像与变化分析](geoai.zh.md)
