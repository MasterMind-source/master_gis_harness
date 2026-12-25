---
description: "配置 GIS 工作台与签名整合包，执行空间预检与审批，并在创造模式下管理本地扩展。"
---

# GIS 快速入门、开箱配置与创造模式

[English](operations.md) | 中文

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 1（空间 Agent 闭环与任务规划）**：覆盖签名整合包安装、四步配置、空间预检与审批、选区附图，以及创造模式下的本地扩展闭环。

**目录**

- [前提与整合包](#choose-and-verify-packs)
- [安装与四步配置](#set-up-the-workbench)
- [数据预检与坐标转换](#ask-the-ai-directly)
- [地图选区与附图审阅](#review-map-inputs)
- [工作流审批与成果核验](#use-the-workbench-and-review-approvals)
- [创造模式与资产固定](#manage-extensions-and-assets)
- [故障排查与数据恢复](#recover-from-common-errors)
- [运行边界](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## 前提与整合包

准备 Node.js 24.9+ 与带 SQLite 的 Python 3.13+。Linux 可选 Native（Bubblewrap + 本地 GIS 库）或 OCI（容器引擎 + 所需镜像）；Windows 与 macOS 使用 OCI。[发行版安装](../../scripts/gis-pack/README.zh.md) · [启动器宿主环境配置](../../apps/gis-launcher-desktop/README.zh.md#host-setup)

<a id="activate-domain-tools"></a>

### 整合包选择

| 任务 | 签名整合包 | 数据与环境 |
| --- | --- | --- |
| 空间预检、坐标转换与选区审阅 | `gis-pack-foundation.dspack` | 纽约恢复示例使用 `EPSG:26918` 的 NYC Open Data 地块与哈德逊高程，原件与备份分开存放。 |
| 入门地块制图 | `gis-pack-scenario-parcel-map.dspack`（引用矢量数据与专业制图整合包） | 入门样例提供 `EPSG:32654` 入口点、洪水面与 DEM，需支持中文字形的 PyQGIS/GDAL 渲染环境。 |
| 地图或属性表要素附加 | `gis-pack-foundation.dspack`（启用矢量预览） | 准备 `EPSG:32648` 的都江堰—映秀—汶川居民点 GeoPackage。 |
| 本地扩展创作（创造模式） | `gis-pack-geoai-dev.dspack`（单独授权实例） | 配置实例隔离 Ed25519 密钥；不可与 `gis-pack-workbench-all.dspack` 同时启用。 |

[入门样例与制图输入](../../packages/gis/map-production/README.zh.md) · [矢量分析手册](vector-analytics.zh.md)

<a id="set-up-the-workbench"></a>

## 安装与四步配置

通过单独取得的可信启动器安装签名发行版，按向导完成四步配置：

1. **策略与预算。** 填写已安装的版本目录、模型 ID `deepseek-flash`、费率表与可选共享用量上限。
2. **模型凭据。** 使用系统凭据库保存并执行离线检查（单独的连接探测会发送计费请求）。
3. **工作区。** 新建实例工作区并选择 Native 或 OCI 运行时，输入与输出均留在该工作区内。
4. **场景预设。** 勾选所需整合包，清零**环境体检**中的必需项报错，点击**保存并验签**后**启动工作台**。[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)

**预期结果。** Web 工作台在实例工作区打开并默认选中 Flash。

![已配置且选中 Flash 的 Web 工作区](../assets/showcase/workspace.png)

<a id="ask-the-ai-directly"></a>

## 数据预检与坐标转换

1. 将源文件放入工作区，与输出目录分开存放。
2. 先执行只读 CRS 与几何预检；坐标系标注有疑问时，先向数据提供方核实再写入。
3. 发送转换指令，执行前核对审批卡。[工作流审批](#use-the-workbench-and-review-approvals)
4. 用独立读取工具重新打开成果，核对 CRS、要素数、几何有效性与 UTF-8 中文属性。

> 检查入口点、洪水面和 DEM 的坐标参考系。将两个矢量图层分别另存为 `EPSG:4326`，并报告输出路径。

**预期结果。** 两份 `EPSG:4326` 副本可独立打开，包含 3 个有效入口点和 1 个有效洪水面，中文属性完整保留。

<a id="review-map-inputs"></a>

## 地图选区与附图审阅

1. 在地图预览或属性表中选中目标要素，点击**添加选择到对话**，发送前确认草稿中的附件名称。
2. 请助手核查选中记录（映秀示例应准确识别为镇）。
3. 附上渲染后的地图 PNG 请求目视审阅，并对照实际图像核对回复。

> 检查预览图中入口名称是否清晰，有无缺字或遮挡。按预定显示尺寸检查标题、图例和配色。

**预期结果。** 审阅指出比例尺/页脚处的缺字以及压在橙色洪水边界上的入口标注。

![入门地图附图的审阅结果](../assets/manual/map-vision-review.png)

![选中的地图要素及针对附件记录的回复](../assets/manual/map-feature-selection.png)

<a id="use-the-workbench-and-review-approvals"></a>

## 工作流审批与成果核验

### 审批卡核对

1. 核对工作流图、输入与参数、锁定资产与资源预算四项摘要，以及运行修订号和执行租约代次。
2. 确认后点击**允许**，否则点击**拒绝**；拒绝后如需继续须重新发起确认卡。[工作流手册](workflows.zh.md)
3. 在结果卡查看状态、路径、CRS、跳过的检查与错误（简体中文界面可展开**原始参数与输出**查看原始载荷）。

**预期结果。** 被拒绝的任务不写入任何成果；重新批准的任务产出可独立打开且与审批范围一致的成果。

<a id="execute-and-deliver"></a>

### 成果核验

1. 用独立 GIS 读取工具打开 GeoPackage，核对要素数、CRS、几何与关键属性。
2. 按目标显示/打印尺寸检查成图标题、图例、中文字体与裁切。
3. 交付 ZIP 时逐项比对文件与随附清单的校验值。[交付格式与记录](../../packages/gis/delivery-export/README.zh.md)

**预期结果。** 交付文件可在第三方 GIS 工具中正常打开，且与清单摘要一致。

<a id="manage-extensions-and-assets"></a>

## 创造模式与资产固定

<a id="approve-and-activate-extensions"></a>

### 本地扩展全生命周期

1. **隔离开发实例。** 为 `gis-pack-geoai-dev.dspack` 使用单独的可信开发发行版，并在验签与启动时分别授权。宿主自动初始化实例隔离的 `0700` 密钥目录（仅含单个 `0600` Ed25519 私钥）、独立公钥、快照存储和撤销日志，并将同一配置接入插件激活、自定义编解码器与可选 QGIS 后台处理。
2. **编写与离线试跑。** 让助手编写 Python 算子、自定义编解码器或 QGIS 脚本/模型（`gis_extension_author`）。宿主在隔离进程执行静态审计与离线试跑，对可恢复错误同轮最多自修复一次，遇到清理、信任、撤销、安全发现或审计截断立即停止。
3. **单次绑定审批与签名。** 确认审批卡（**允许一次**），绑定宿主 OS 审核主体、会话、轮次、调用与候选摘要。宿主复核授权与摘要后本地签名并挂载活动快照。
4. **跨会话发现与锁内撤销。** 在同一实例开启新会话，不注入快照线索，通过 `gis_discover_capabilities` 与 `gis_extension_run_operator` 自动发现并运行，再独立读回成果；日常通过 `gis_extension_manage`（`status`、`setEnabled`、`rollback` 及带 `expectedSnapshotId` 的锁内 `revoke`）管理。[扩展架构说明](../../packages/gis/agent-plugin-creation/README.zh.md)

> 请在工作台里找出刚安装的本地 GIS 扩展，用它处理工作区里的 `data/sichuan-stations.csv`。把统计 JSON 保存到新的输出目录，并报告各类站点数。

**预期结果。** 新会话自动发现该快照并产出与独立 OGR 一致的统计（实测覆盖全部 843 条四川站点、共五类）；锁内撤销后再次执行返回 `EXTENSION_REVOKED` 且零写入。

![本地 Python GIS 扩展试跑通过、发布状态与快照摘要](../assets/manual/extension-creation-publish.png)

<a id="pin-hot-plug-assets"></a>

### 数据资产固定

将已审核的样式和规则数据固定为不可变资产快照供后续复用；可执行扩展需单独审核。[固定资产快照](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## 故障排查与数据恢复

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| GeoTIFF 无法打开 | 栅格文件被截断或损坏。 | 只读排查，向提供方取得完整备份后重开。 |
| 地块位置偏移 | CRS 标注与实际坐标冲突（如米制坐标约 X 580,000 / Y 4,510,000 却标为经纬度）。 | 只读检查，与提供方核实真实 CRS 后基于原件重投影。 |
| 拒绝后停在待审批 | 上一次确认被操作员拒绝。 | 发起新的确认卡，核对摘要后选择**允许**。 |
| 审批摘要失效 | 输入已改动（即使修改单个 DEM 像元也会令审批失效）。 | 刷新运行并重新审批，未受影响节点复用已有成果。 |
| 附加选区已过期 | 草稿中的地图或表格选区超时。 | 移除旧附件，重新选点并附加发送。[选区恢复](vector-analytics.zh.md#recover-from-common-errors) |
| 就绪状态过期或未知 | 缺少最新体检结果。 | 在启动器重新运行**环境体检**。 |
| `EXTENSION_REVOKED` 或存储根目录缺失 | 快照已在锁内撤销，或扩展存储目录不可用（归为 `unknown`）。 | 确认撤销状态或恢复存储目录（缺失根目录绝不会误触发创造模式）；审核替代快照后再运行。 |
| 签名前归档与构建不一致 | 暂存 `.dspack` 与当前构建 `lib/` 文件不符。 | 使用带 `--check-runtime` 的签名脚本做纯数据比对（不执行未签名代码），按报错重打后再签。 |
| 重型栅格拒绝准入 | 可用内存低于阈值或存在独占租约。 | 核对[运行边界](#boundaries-and-advanced-tips)并等待租约释放。 |

### 纽约地形与地块数据恢复

1. 只读排查 `terrain.tif` 与 `parcels.gpkg`，确认截断与 CRS 错配。
2. 取得 `backup.tif` 与 `original.gpkg`，确认两者均为 `EPSG:26918`。
3. 基于核实原件重投影为 `EPSG:4326`，并用 GDAL/OGR 独立读回两份文件。

> 核对 `backup.tif` 和 `original.gpkg` 的坐标参考系，将地块转换为 `EPSG:4326` 并保存为 `runs/parcels_wgs84.gpkg`。报告栅格行列数和地块数量。

**预期结果。** `backup.tif` 为 241 × 244；`runs/parcels_wgs84.gpkg` 含 799 个地块且属性完整。

![地形与地块数据恢复及纠正后的地图](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## 运行边界

- **技能可见范围。** 目录共 27 项技能；20 个整合包中模型可见技能去重后为 13 项，其余为操作员专用（如 `gis-environment-diagnosis`）、延后项或策略限制项。
- **重型栅格护栏。** 重型栅格进程需 6 GiB 内存并另留 1 GiB 宿主可用内存，且受独占租约约束。
- **开发整合包互斥。** 即使具备开发授权，`gis-pack-geoai-dev.dspack` 也不能与 `gis-pack-workbench-all.dspack` 同时启用。
- **延后遥感与云连接器。** 15 个延后遥感领域暂无在线读回实证；2 个云连接器（GEE、OGC Processes/WPS）不在 20 个本地整合包内，需单独授权与服务配置。[GeoAI 手册](geoai.zh.md) · [返回总览](../../README.zh.md)
