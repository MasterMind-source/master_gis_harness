---
description: "离线试跑 GIS 本地扩展，审批并签名确切候选版本，管理活动快照并固定不可变数据资产。"
---

# 创造模式与扩展管理

[English](creation-mode.md) | 中文

在隔离开发实例中试跑 Python 算子、自定义编解码器或 QGIS Processing 扩展。审批并签名已审阅的候选版本，在新会话中发现扩展，再管理或撤销活动快照。单独固定样式与规则数据，以便复现运行。

![GIS 工作台中的扩展编写、试跑、审阅与发布](../assets/showcase/extension-creation-loop.webp)

**阅读导引**

- [隔离开发实例与签名密钥](#isolated-dev-keys)
- [三类扩展编写与离线试跑](#author-and-trial-extensions)
- [单次审批、签名挂载与跨会话发现](#approve-and-activate-extensions)
- [GIS 内容中心](#gis-content-center)
- [扩展生命周期与锁内撤销](#lifecycle-and-revocation)
- [不可变数据资产固定](#pin-hot-plug-assets)
- [故障排查](#recover-from-common-errors)
- [安全与运行边界](#honest-boundaries-and-advanced-tips)

<a id="isolated-dev-keys"></a>

## 隔离开发实例与签名密钥

1. 使用暂存时指定了 `--include-dev` 的可信开发发行版。直接选用 `gis-pack-geoai-dev.dspack`，验签与启动时分别授予 `--authorize-geoai-dev`。即使授予该权限，开发整合包仍与 `gis-pack-workbench-all.dspack` 互斥。使用 QGIS 脚本或模型时加装 `gis-pack-qgis.dspack`。[整合包选择](operations.zh.md#activate-domain-tools)
2. 构建发布者签名的开发发行版时，使用实体化暂存，并在两个暂存命令中均传入 `--include-dev`。签名工具报告运行时不一致时，重新构建并暂存。[发布者签名](operations.zh.md#sign-a-release)
3. 使用已核验的私有存储启动获授权的开发实例。宿主创建或重开实例隔离的密钥目录，其中仅有一个 Ed25519 私钥。POSIX 宿主上的密钥目录和私钥权限分别为 `0700` 和 `0600`。公钥、快照存储、撤销日志与检查点均位于密钥目录及会话工作区之外。插件启用、自定义编解码器和可选的 QGIS Processing 共用同一信任配置。[开发存储策略](../../packages/gis/launcher-core/README.zh.md#host-policy)

Windows 通过固定 NTFS 句柄核对私有存储的属主与 ACL。无法核验权限时，拒绝访问并返回 `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED`。[平台验证矩阵](operations.zh.md#platform-maturity)

发布者发行版、开发测试整合包与本地签名扩展各属一个信任域，分别使用独立的 Ed25519 密钥。测试密钥仅供测试发行使用。可执行扩展须单独试跑并审批。不可变样式与规则数据使用独立的资产固定机制。[资产固定](#pin-hot-plug-assets)

<a id="author-and-trial-extensions"></a>

## 三类扩展编写与离线试跑

1. 使用 `gis_extension_author` 暂存一个 Python 算子、自定义编解码器或 QGIS Processing 脚本／模型。提供少量获准样本，声明预期取值范围、保留的要素或输出几何。QGIS 试跑时，以 `GIS_SANDBOX_MODE=L1_OCI` 配置隔离运行进程，并在 `GIS_QGIS_PROCESSING_SHA256` 设置宿主已批准的可执行文件摘要。[离线试跑要求](../../packages/gis/agent-plugin-creation/README.zh.md#offline-extension-trials)
2. 宿主对确切候选版本进行静态审计与隔离离线试跑。在回执中核对声明的取值范围、要素保留情况、缓冲面或质心成果。原始回执绑定样本、候选载荷、审计、执行与独立回读。保留原始回执与候选版本供审批。宿主退出试跑时清除私有暂存。
3. 发生可恢复错误且诊断结果返回 `selfRepair: 'once'` 时，宿主允许在同一轮内对同一扩展标识与类型最多自修复 1 次。清理、信任、撤销或安全检查失败，或审计结果截断时，立即停止。终止性拒绝会耗尽本轮修复额度。

<a id="approve-and-activate-extensions"></a>

## 单次审批、签名挂载与跨会话发现

1. 核对绑定审批卡并点击**允许一次**。审批绑定宿主 OS 审核主体、会话、当前轮次、调用、操作、确切候选摘要、所选快照及签名密钥指纹。已拒绝、取消或消耗的审批无法授权签名。
2. 宿主只消费一次审批，复核授权、原始试跑回执、描述符、载荷摘要与固定密钥。宿主在本地签名，核对当前选择仍与批准时预期一致后挂载快照。确认挂载快照与本地签名修订版及已审阅试跑回执一致。
3. 在同一实例开启新会话，用 `gis_discover_capabilities` 发现活动扩展，无需提供快照线索。Python 算子用 `gis_extension_run_operator` 执行，传入已批准的 `extension_id` 和 `snapshot_id`。自定义编解码器用 `gis_format_decode`，传入 `codec_extension_id` 和已批准的 `snapshot_id`。QGIS 脚本与模型用 `gis_ext_qgis_processing.run`，传入已批准的 `extension_id` 与 `snapshot_id`，并将 `algorithmId` 设为 `qgis_script` 或 `qgis_model`。独立重开成果核验。[扩展架构](../../packages/gis/agent-plugin-creation/README.zh.md)

> 找到刚安装在工作台的本地 GIS 扩展，对 `data/sichuan-stations.csv` 运行。将汇总 JSON 保存到新的输出目录，并按站点类型报告数量。

**预期结果。** 新会话自动发现已挂载快照，汇总结果与 OGR 独立统计一致，四川共 843 个站点，分为 5 类。

![本地 Python 扩展试跑、发布状态与快照摘要](../assets/manual/extension-creation-publish.png)

### 签名 QGIS 脚本与模型

完成审批、签名与挂载后，在已配置的离线环境中固定活动脚本与 `.model3` 快照。执行前核对四项工作流审批摘要。对原始岷江子流域运行 100 米缓冲脚本与质心模型，分别写入 GeoPackage，独立重开并核对几何数量。[工作流审批基础](operations.zh.md#use-the-workbench-and-review-approvals)

> 对原始岷江子流域运行已批准的 100 米缓冲脚本与中心点模型。分别保存成果并报告要素数。

**预期结果。** 脚本产出 64 个有效缓冲面，模型产出 64 个质心点。

![已批准的 QGIS 脚本和模型生成的岷江子流域成果](../assets/manual/qgis-custom-processing.png)

<a id="gis-content-center"></a>

## GIS 内容中心

从右侧栏打开**内容中心**，也可点击会话顶部的状态按钮。按钮显示当前整合包修订号（`packRevision`）及环境体检中降级或阻断的能力层级数。会话清单涵盖整合包、资产、技能、扩展、连接器和授权。

每项内容分别标示已安装、已就绪、已启用、已挂载和已撤销五种独立状态。生效徽标标明变更时机，分别为**立即生效**（`instant-hot`）、**下一轮**（`next-turn`）、**重启实例**（`instance-restart`）和**重启启动器**（`launcher-restart`）。

针对活动会话，内容中心提供五个仅限宿主所有者（`owner-only`）的 RPC（`listContent`、`inspectContent`、`setActiveTools`、`rescanSkills` 和 `setConnectorState`）。LiveShare 禁止查看者访问 `gisContentCenter/` 前缀下的全部操作。[内容中心参考](../../packages/gis/content-center/README.zh.md)

<a id="lifecycle-and-revocation"></a>

## 扩展生命周期与锁内撤销

在**内容中心** → **自编开发扩展**中选择操作，预览操作名称、扩展 ID 和预期快照。面板会在添加草稿前提示冲突。请先发送或清除已有文字和附件，或等待当前请求结束。点击**将草稿加入聊天**，核对并发送请求后，Agent 可调用 `gis_extension_manage`。每项变更都须单独获得单次审批，并以当前 `snapshot_id` 作为 `expectedSnapshotId`。

| 操作 | 效果 |
| --- | --- |
| `status` | 检查当前选中的签名快照，包括是否停用或撤销。 |
| `setEnabled` | 启用或停用所选快照。启用要求快照有效且未撤销。 |
| `rollback` | 从选择历史中恢复已核验的前序快照，并保留启用状态。 |
| `revoke` | 在活动选择写锁内核对 `expectedSnapshotId`，复核授权，再为确切快照追加不可逆撤销记录。 |
| `uninstall` | `uninstall(id, expectedSnapshotId)` 在同一写锁内核对所选快照，移除当前选择与回滚指针。保留已发布快照与撤销记录供审计。 |

验证撤销后零写入时，先记录所选快照标识与撤销回执，再用相同输入调用同一算子并指定新的输出位置。确认返回 `EXTENSION_REVOKED`，并检查该位置没有写入文件。审阅并批准替代快照后方可使用。

<a id="pin-hot-plug-assets"></a>

## 不可变数据资产固定

将获准样式和规则数据固定到不可变快照，使后续运行按同一摘要解析出相同资产版本。在工作流审批卡上核对资产摘要。文件访问、工具执行和工作流运行均需各自授权。可执行载荷需单独编写、试跑和签名审批。[固定资产回读](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | 验签或启动缺少本次开发授权。 | 暂存时指定 `--include-dev`，验签和启动时分别授予 `--authorize-geoai-dev`。 |
| `EXTENSION_NOT_ACTIVE` | 请求的签名快照已停用或已不是所选快照。 | 用 `status` 检查并选用或启用已批准的活动快照。 |
| `EXTENSION_REVOKED` | 快照或签名者已撤销。 | 停用该快照，确认被拒调用未写入成果，再审批替代版本。 |
| 存储根目录缺失或发现状态为 `unknown` | 无法解析实例配置的扩展存储。 | 恢复可信存储根目录并核对配置。根目录缺失不会触发扩展编写。 |
| 所选快照变化后返回 `INVALID_ACTIVE` | `expectedSnapshotId` 与当前选择不一致。 | 再次检查 `status`，对当前快照重新申请审批后再试。 |
| `EXTENSION_SNAPSHOT_INVALID` | 固定快照或签名载荷未通过核验。 | 恢复完整的获准快照，核验其文件后再执行。 |
| `UNSAFE_DEV_EXTENSION_STORAGE`、`KEY_INVALID`、`INVALID_PAYLOAD` 或 `REVOCATION_INVALID` | 报告所指的开发存储、签名密钥、快照载荷或撤销记录未通过核验。 | 核对预期属主 UID 与权限，包括 `0700` 密钥目录和 `0600` 私钥。使用实际文件与目录，修复密钥存储时核对密钥配对。必要时从私有备份恢复可信文件。 |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` | Windows 上的权限检查无法确认访问权限为私有。 | 检查私有存储是否位于 NTFS，并确认启动器能核验其属主和 ACL。 |
| 离线试跑失败 | 候选版本、样本或已配置的运行时未通过审计、执行或回读。 | 按试跑诊断修正具体问题。只有可恢复错误可在同轮内使用获准修复次数。遇清理、信任、撤销、安全或审计截断问题时停止。 |
| GDAL/OGR 配方要求使用 GeoPackage | 源文件为 GeoJSON。 | 若获准使用 `gis_io_convert.batch`，对显式声明 WGS84 的单图层输入使用 `vector_geojson_to_gpkg`。否则在会话工作区提供预先转换的 GeoPackage。使用相对工作区的路径和确切的图层名。 |
| `map.produce_cartography` 报告工作进程失败 | 宿主校验 `code`、`phase` 和 `reason`，仅返回预定义的值，并过滤包括堆栈跟踪在内的工作进程原始输出。 | 按报告提示处理。若 `execute` 阶段返回 `PROCESS_FAILED` 且原因为 `FAILED`，检查 QGIS 运行时与分配的内存。导出图幅较大时，缩小页面尺寸或降低 DPI。 |
| `APPROVAL_REJECTED`，且 `denial.reason: policy-never` | 策略禁止发起审批。 | 停止重试。等待用户切换到 `workspace-write / ask` 后再申请单次批准。 |
| `PUBLICATION_UNKNOWN` | 发布结果未知。 | 停止变更，核对活动选择及撤销检查点后再发起操作。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 安全与运行边界

试跑离线读取获准输入并隔离输出。试跑暂存无法访问永久签名密钥，也无法变更活动选择。永久密钥、信任记录与原始审批凭证由宿主管理。禁止任意 GPU 脚本。试跑仅覆盖小样本，实际成果须独立核验。

交付经核验的 `map.produce_cartography` 打印版式时，在同一会话中使用 `gis.delivery.export`。在 `single-v1` 模式下传入已完成的制图调用 ID、`layout.png` 相对会话工作区的确切路径，以及新的 ZIP 路径。此模式打包单个版式。导出工具对照回执核验原始 `production.json`，并检查同目录下 PNG 的大小、SHA-256 和文件签名。ZIP 包含 `map/map.png` 和交付清单。[交付导出](../../packages/gis/delivery-export/README.zh.md)

参见[工作台配置与运行限制](operations.zh.md#boundaries-and-advanced-tips)、[DAG 审批](workflows.zh.md#use-the-workbench-and-confirm-the-run)及内置 Processing 步骤的 [QGIS 目录配方](domain-recipes.zh.md#qgis-catalog-recipes)。
