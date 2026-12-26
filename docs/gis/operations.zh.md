---
description: "安装 GIS 签名发行版，选择整合包，配置工作台，并核验空间转换结果与交付成果。"
---

# 快速开始与环境配置

[English](operations.md) | 中文

<a id="what-problems-it-solves"></a>

安装 GIS 签名发行版并配置隔离工作区，写入前检查源数据，执行前核对审批，完成后核验成果。按下列导读查找具体任务。

**阅读导引**

- [快速开始与环境配置](#choose-and-verify-packs)涵盖安装、整合包选择与恢复。
- [数据展示、交互与专业制图](visualization-studio.zh.md)涵盖地图选区附件、地形拾取与 QGIS 版式。
- [创造模式与扩展管理](creation-mode.zh.md)涵盖本地编写、签名与撤销。
- [工作流编排、批处理与交付](workflows.zh.md)涵盖 DAG 审批、CSV 批处理与可复现交付。
- [GeoAI 空间建模与评测](geoai.zh.md)涵盖硬件规划、训练与离线评测。
- [专业领域计算速查](domain-recipes.zh.md)涵盖空间算子与引擎要求。

**目录**

- [前提与整合包](#choose-and-verify-packs)
- [整合包选择](#activate-domain-tools)
- [安装与四步配置](#set-up-the-workbench)
- [数据预检与坐标转换](#data-preflight-and-reprojection)
- [审批基础与成果核验](#use-the-workbench-and-review-approvals)
- [故障排查与数据恢复](#recover-from-common-errors)
- [运行边界与进阶导读](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## 前提与整合包

启动器需要可信的 Node.js 24.9+ 与带 SQLite 的 Python 3.13+。Linux 可选 Native（Bubblewrap 与本地 GIS 库）或 OCI（容器引擎与所需 Linux 镜像）。Windows 与 macOS 的普通实例使用 OCI。原生 Windows 无法满足开发实例的 POSIX 私钥检查，须在能验证 POSIX 属主与权限的宿主启动该实例。[启动器宿主环境配置](../../apps/gis-launcher-desktop/README.zh.md#host-setup)

从独立渠道获取可信 GIS 启动器与签名发行版。验签会核对固定发布者、清单签名、运行时文件与整合包摘要。准备可存入系统凭据库的模型凭据与可写的实例工作区。可在配置向导中设置共享费用上限。按所选运行模式执行启动器的**环境体检**，或以 `{"mode":"native"}` 或 `{"mode":"oci"}` 调用 `gis-doctor`。启动前处理全部必需项失败，并核对所需功能的可选检查结果。[发行版安装](../../scripts/gis-pack/README.zh.md) · [宿主策略与环境体检](../../packages/gis/launcher-core/README.zh.md)

从源码部署时，运行独立的环境诊断命令。启动器的 `gis-doctor` 子命令使用上文所示的实例模式。

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

用 `--json` 输出机器可读报告，`--config` 接受内联 JSON 或 JSON 文件，`--env-spec` 接受环境规范文件。报告核验三类 Python。

| 角色 | 配置 | 检查要求 |
| --- | --- | --- |
| 必需 `hostPython` | `hostPythonPath` / `GIS_HOST_PYTHON` | 检查宿主解释器。 |
| 必需 `workerPython` | `pythonPath` / `GIS_BACKEND_PYTHON` | 要求 Python 3.14 至低于 3.15。 |
| 可选 `gpuPython` | `gpuPythonRoot` / `GIS_GPU_PYTHON_ROOT` | 要求 Python 3.12 至低于 3.13，并核验安装前缀、机器架构、平台、CPython ABI（`SOABI`）及 `extensionSuffix`。 |

必需项检查失败时实例未就绪。可选的 GPU 检查失败时，报告标记为降级。

<a id="activate-domain-tools"></a>

### 整合包选择

按任务选用签名 `.dspack` 文件。GIS 工具默认未加载，由工作台从已授权组合中按需发现并挂载。每个 GIS 组合均包含基础整合包。场景、旗舰与别名整合包引用实体整合包。选用后工具可被发现，宿主还需单独授予文件访问权限并配置所需引擎。[整合包声明](../../packages/gis/bundle-manifest/packs/)

| 类型 | 整合包 | 用途或组成 |
| --- | --- | --- |
| 实体 | `gis-pack-foundation.dspack` | 工作区、预览、元数据、预检、坐标转换、GDAL/OGR、工作流与交付。 |
| 实体 | `gis-pack-vector-data.dspack` | 矢量几何、叠加、连接、拓扑与空间 SQL。PostGIS 需单独授权。 |
| 实体 | `gis-pack-cartography-pro.dspack` | 样式、版式、标注、图册与地图生产。 |
| 实体 | `gis-pack-terrain-hydro.dspack` | 栅格操作、地形派生、视域、汇流、流域与淹没初筛。 |
| 实体 | `gis-pack-spatial-analytics.dspack` | 路网、可达性、空间统计、插值与时间序列分析。 |
| 实体 | `gis-pack-remote-sensing.dspack` | 变化检测、影像、光谱等已审核遥感工具，部分应用领域暂缓开放。 |
| 实体 | `gis-pack-3d-pointcloud.dspack` | PDAL、点云处理、表面与场景工具、三维瓦片与 WebGL2 预览。 |
| 实体 | `gis-pack-geodesy-survey.dspack` | 大地参考、平差、导线检验、GNSS 与 RTKLIB。 |
| 实体 | `gis-pack-ext-engines.dspack` | GRASS GIS、SAGA GIS、WhiteboxTools 与 OTB 适配器。 |
| 实体 | `gis-pack-qgis.dspack` | QGIS Studio、版式桥接、Processing 与 QGIS Desktop MCP 发行文件。 |
| 实体 | `gis-pack-photogrammetry.dspack` | 相机检查、COLMAP 与 OpenDroneMap 重建。 |
| 实体 | `gis-pack-geoai-dev.dspack` | GeoAI 与创造模式。须在能验证 POSIX 密钥属主与权限的宿主上，另建开发实例并单独授权后明确选用。 |
| 场景 | `gis-pack-scenario-accessibility.dspack` | `gis-pack-vector-data` + `gis-pack-spatial-analytics`。 |
| 场景 | `gis-pack-scenario-aerial-reconstruction.dspack` | `gis-pack-photogrammetry` + `gis-pack-3d-pointcloud`。 |
| 场景 | `gis-pack-scenario-change-detection.dspack` | `gis-pack-remote-sensing` + `gis-pack-terrain-hydro`。 |
| 场景 | `gis-pack-scenario-parcel-map.dspack` | `gis-pack-vector-data` + `gis-pack-cartography-pro`。 |
| 场景 | `gis-pack-scenario-survey-model.dspack` | `gis-pack-geodesy-survey` + `gis-pack-3d-pointcloud`。 |
| 场景 | `gis-pack-scenario-watershed-map.dspack` | `gis-pack-terrain-hydro` + `gis-pack-cartography-pro`。 |
| 旗舰 | `gis-pack-workbench-all.dspack` | 包含上列 10 个常规领域整合包和随组合加载的基础整合包。排除开发创作与任意代码执行。 |
| 别名 | `gis-pack-cartography.dspack` | `gis-pack-cartography-pro` 的兼容别名。 |

完整目录包含 12 个实体整合包、6 个场景整合包、1 个旗舰整合包和 1 个兼容别名。整合包组合自动包含 `gis-pack-foundation`。入门地块制图选用地块场景，使用 `EPSG:32654` 的入口点、洪水面和 DEM，并准备支持中文字形的 PyQGIS/GDAL 渲染环境。纽约恢复示例准备 NAD83 / UTM 18N（`EPSG:26918`）的 NYC Open Data 地块与哈德逊高程。分开保存核验过的原件与备份。[入门制图输入](../../packages/gis/map-production/README.zh.md)

<a id="set-up-the-workbench"></a>

## 安装与四步配置

使用单独取得的可信启动器安装签名发行版，按向导完成四步配置。进入向导前先核对启动器部署配置。

**可信构建与 Node。** 桌面版优先使用编译期 `GIS_LAUNCHER_BUILD_DIR`，其次使用环境变量 `GIS_LAUNCHER_TRUSTED_DIR`。两者均未设置时，在资源目录、可执行文件同级目录及系统数据目录中查找 `trusted`。构建产物须匹配 `GIS_LAUNCHER_BUILD_SHA256`，否则启动返回 `CHECK_LAUNCHER_PATHS`。Node 使用 `GIS_LAUNCHER_NODE` 指定的绝对路径，或随附的同级 `node` 或 `node.exe`，并须匹配编译期 `GIS_LAUNCHER_NODE_SHA256`。解析过程不搜索 `PATH`，可执行文件无法确认可信时返回 `CHECK_LAUNCHER_NODE`。

**可信 Python。** 启动器在受保护的 Unix 安装中默认使用 `/usr/bin/python3`。Windows 和覆盖 Unix 默认解释器的场景下，桌面启动器在构建时通过 `GIS_LAUNCHER_PYTHON_SHA256` 固定可信 SHA-256 摘要，并在运行时通过 `GIS_LAUNCHER_PYTHON` 接收与之匹配的规范化绝对路径。使用带 SQLite 的 Python 3.13+。解释器不可信时返回 `CHECK_LAUNCHER_PYTHON`，无 `PATH` 回退。

**签名发行版选择。** 显式配置的 `policy.directory` 优先于 `GIS_LAUNCHER_RELEASE_DIR`，并将发现范围限制在指定目录。未指定目录时，启动器依次扫描 `GIS_LAUNCHER_RESOURCES`、`GIS_LAUNCHER_SIBLING` 和 `GIS_LAUNCHER_SYSTEM_DATA` 下的签名 `releases/<sha256>` 目录，并按摘要去重。请从 `list.releaseCandidates` 中选择。版本号仅供参考。通过 `configure.policy` 固定所选 `directory` 和 `digest`。`verify` 与 `start` 均依据已签名的 `gis-release-manifest.v2.json` 重新核对绑定。

若返回 `RELEASE_SELECTION_REQUIRED`，请选择验签通过的候选项。若返回 `RELEASE_DIGEST_MISMATCH`，请核对所选目录与预期摘要。若返回 `UNSAFE_RELEASE`、`CHECK_RELEASE_PATHS` 或 `SIGNATURE_INVALID`，请检查可信安装并恢复已核验的发行版后再试。

**离线费率。** 桌面配置向导从 `list.usage.offlinePricing`（`schemaVersion: 1`、`version: 1`、`currency: "USD"`）预填费率，单位为每 token 十亿分之一美元。上下文大小和两项费率可用正整数手动覆盖。未知模型须明确确认费率（`CONFIRM_MODEL_TARIFF`），缺少费率返回 `CONFIGURE_TARIFF`。

| 模型 | 上下文（token） | 输入费率 | 输出费率 |
| --- | --- | --- | --- |
| `deepseek-flash` | 1,048,576 | 140 | 280 |
| `deepseek-v4-pro` | 1,048,576 | 1,740 | 3,480 |

**超时设置。** 通过启动器核心的 `configure.policy` 或 `policy.json` 设置 `probeTimeoutMs`（默认 30,000 ms）与 `startupTimeoutMs`（默认 60,000 ms）。桌面配置向导的 `InitialPolicy` 会拒绝这两个额外字段。两项设置均接受 1,000 至 600,000 ms 的整数。无效值返回 `INVALID_TIMEOUT`。等待就绪超时返回 `DSH_TIMEOUT`，关闭宽限为 5,000 ms。代理的请求头、请求接收及上游请求时限分别为 10,000、30,000 和 600,000 ms。策略默认 `concurrency=4`。

1. **策略与预算。** 选择验签通过的发行版候选项和模型，核对预填费率，按需设置共享费用上限。
2. **模型凭据。** 将凭据存入系统凭据库并执行离线检查。单独的连接探测会发送计费请求。
3. **工作区。** 填写实例 ID 并选择 Native 或 OCI，使用 OCI 时选择容器引擎。输入和输出均留在创建后的工作区内。
4. **场景预设。** 单选一个场景并点击**创建工作区**。若发行版没有场景预设，从向导打开实例编辑器。在编辑器中调整整合包，处理**环境体检**中的必需项失败。点击**保存并验签**，再点击**启动工作台**。[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)

**预期结果。** Web 工作台在实例工作区打开并选中 Flash。

![已配置且选中 Flash 的 Web 工作区](../assets/showcase/workspace.png)

<a id="ask-the-ai-directly"></a>

<a id="data-preflight-and-reprojection"></a>

## 数据预检与坐标转换

1. 将源文件放入工作区，与输出目录分开存放。
2. 先执行只读 CRS 与几何预检。坐标系标注有疑问时，先向数据提供方核实再写入。
3. 发送转换指令，执行前核对审批卡。[审批基础](#use-the-workbench-and-review-approvals)
4. 使用独立读取工具重开成果，核对 CRS、要素数、几何有效性与 UTF-8 属性。编辑后关闭 GeoPackage，缓冲与面积计算使用米制投影 CRS。

> 检查入口点、洪水面和 DEM 的坐标参考系。将两个矢量图层分别另存为 `EPSG:4326`，并报告输出路径。

**预期结果。** 两份 `EPSG:4326` 副本均可独立打开，包含 3 个有效入口点和 1 个有效洪水面，中文属性完整保留。

<a id="review-map-inputs"></a>

附加选区与 PNG 附图审阅见 [2D 选区联动与附图审阅](visualization-studio.zh.md#map-selection-and-visual-review)。

<a id="use-the-workbench-and-review-approvals"></a>

## 审批基础与成果核验

工作台通过模型可见历史投影、上下文压缩（context compaction）与逐请求核验 GIS 状态管理长会话。

**历史载荷。** `projectModelMessages` 保留原始审计事件。默认设置为 `historicalCodePolicy.enabled=true`，已完成轮次中符合条件的载荷在模型所见历史中替换为 `HistoricalPayloadHandle`。UTF-8 字节门槛分别为 `assistant-code` 的 `assistantCodeBytes=2048`、`extension-source` 与 `geoai-script` 共用的 `sourceBytes=1024`、`workflow-arguments` 的 `workflowBytes=4096`，以及 `tool-output` 的 `toolOutputBytes=4096`。

句柄携带 `requiresReadBack=true` 和 `executionAuthorized=false`。使用 `readBackHistoricalPayload` 重新核验授权并读取内容。句柄失效时，回读报告的原因包括 `revoked`、`invalidated`、`unreadable` 和 `digest-mismatch`。`evictionFingerprint` 变化时，`token-meter` 将缓存的用量锚点置为失效，并重新估算输入 token 数。

**上下文压缩。** GIS 预设启用 `compaction-basic` 和 `command-compact`，保持 `compaction-tool-result-pruner` 禁用。默认值为 `auto=true`、`thresholdRatio=0.8`、`retainRatio=0.16`、`headroomTokens=65536`、`compactionRetries=1` 和 `maxOverflowRetries=1`。可运行 `/compact` 手动压缩。压缩器在独立副本上按确定性规则脱敏多行 PEM、分散在不同文本块中的敏感信息、认证头、嵌套 JSON、工具参数与私有路径。原始审计日志保持完整。

**逐请求 GIS 状态。** 工作台在每次 `agent/request-projection` 时重新核验 `gis-state`，以 `source.kind=request-state` 和 `form=snapshot` 记录初始快照及后续变化，内容相同时去重。该段用工作区根目录路径的 SHA-256 摘要标识工作区，并报告 `profile`、`packs`、`packRevision`、`bundleVersion` 和 `activatedTools`。可用时还包含 `selectionVersion` 和 `workflow` 信息，后者携带当前活动运行或最近一次已完成运行的摘要及产物或回执引用。工作台会按配置的预算截断状态。默认预算为 `maxBytes=4096`、`maxItems=8`、`maxReferences=24` 及 `snapshotBytes=32768`。

### 审批卡核对

1. 核对工作流图及依赖、输入与参数、锁定资产及资源预算四项摘要，以及运行修订号和执行租约代次。
2. 点击**允许**执行，或点击**拒绝**停止。拒绝后如需继续，须重新发起审批卡并核对新摘要再批准。任一绑定项变更后均须重新审批。
3. 在结果卡查看状态、路径、CRS、跳过的检查与错误。简体中文界面可展开**原始参数与输出**查看原始载荷。

**预期结果。** 被拒绝的运行不写入成果。重新获批的成果可独立打开且符合审批范围。

参见 [DAG 审批](workflows.zh.md#use-the-workbench-and-confirm-the-run)、[批处理审批](workflows.zh.md#run-a-table-driven-batch)和[扩展签名审批](creation-mode.zh.md#approve-and-activate-extensions)。

<a id="execute-and-deliver"></a>

### 成果核验

1. 用独立 GIS 工具打开 GeoPackage，核对要素数、CRS、几何有效性与关键属性。
2. 按目标显示或印刷尺寸检查成图标题、图例、字体覆盖与裁切。
3. 交付 ZIP 时，逐项比对文件与随附 `manifest.json` 的摘要。[交付格式](../../packages/gis/delivery-export/README.zh.md)

**预期结果。** 交付文件可在第三方 GIS 工具中打开，且与清单摘要一致。

<a id="manage-extensions-and-assets"></a>

<a id="approve-and-activate-extensions"></a>

<a id="pin-hot-plug-assets"></a>

开发操作见[扩展签名与挂载](creation-mode.zh.md#approve-and-activate-extensions)和[数据资产固定](creation-mode.zh.md#pin-hot-plug-assets)。

<a id="recover-from-common-errors"></a>

## 故障排查与数据恢复

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| GeoTIFF 无法打开 | 栅格截断或损坏。 | 只读检查，向数据提供方取得已核实备份并重新打开。 |
| 地块与底图错位 | 声明的 CRS 与存储坐标不符，例如 X 580,000 / Y 4,510,000 附近的米制坐标被标成度。 | 只读检查，与数据提供方确认真实 CRS，基于核实后的原件重投影。 |
| 运行仍在等待审批 | 上一次确认被拒绝。 | 请求新审批卡，核对摘要并点击**允许**。 |
| 审批摘要已过期 | 输入发生变化。变更 1 个 DEM 像元也会使审批失效。 | 刷新运行并审批更新后的摘要。未变化的步骤复用缓存成果。 |
| 地图或属性表选区过期 | 草稿引用了超时选区。 | 移除旧附件，重新选取要素并附加。[选区恢复](visualization-studio.zh.md#recover-from-common-errors) |
| 环境就绪状态过期或未知 | 缺少当前环境检查。 | 重新运行**环境体检**或 `gis-doctor`，按报告提示处理。 |
| `EXTENSION_REVOKED` 或存储根目录缺失 | 快照已在锁内撤销，或扩展存储无法解析（`unknown`）。 | 确认撤销或恢复可信存储根目录。快照已撤销时审批替代版本。[扩展恢复](creation-mode.zh.md#recover-from-common-errors) |
| 签名前整合包运行时不一致 | 归档中的运行时文件与 `runtime/packages` 下的 `lib/` 暂存副本不一致。 | 在发行签名工具的 `sign` 或 `test-sign` 命令末尾加 `--check-runtime`。工具按字节比对，不执行未签名代码。干净的宿主构建会清理旧 JavaScript 分片。重新构建并暂存所报文件后再签名。 |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` 或 POSIX 私有文件错误 | 共用的 `assertPrivatePermissions` 无法确认开发存储、签名密钥、快照文件或撤销记录的访问权限为私有。 | 移除符号链接，核对预期属主 UID、`0700` 密钥目录与 `0600` 私钥权限。POSIX 检查失败可返回 `UNSAFE_DEV_EXTENSION_STORAGE`、`KEY_INVALID`、`INVALID_PAYLOAD` 或 `REVOCATION_INVALID`。请在能核验 POSIX 属主与权限的宿主上运行开发实例。 |
| 重型栅格任务被拒绝 | 可用内存低于阈值，或独占租约正被其他任务占用。 | 检查可用内存，等待活动租约释放。[运行限制](#boundaries-and-advanced-tips) |

### 纽约地形与地块恢复

1. 只读检查 `terrain.tif` 与 `parcels.gpkg`，定位截断与 CRS 不匹配。
2. 恢复 `backup.tif` 和 `original.gpkg`，确认两者均为 `EPSG:26918`。
3. 将已核实的地块原件重投影至 `EPSG:4326`，使用 GDAL/OGR 独立打开恢复后的栅格与重投影地块。

> 检查 `backup.tif` 与 `original.gpkg` 的 CRS，将地块重投影至 `EPSG:4326`，保存为 `runs/parcels_wgs84.gpkg`。报告栅格尺寸和地块数。

**预期结果。** `backup.tif` 尺寸为 241 × 244。`runs/parcels_wgs84.gpkg` 包含 799 个重投影地块，属性完整。

![地形与地块恢复及纠偏后的地图](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

- **模型可见技能。** 启动器按整合包限定的配置档中，模型可见技能的并集为 13 项。全部配置档的并集为 26 项，单一配置档最多 10 项。`skill-gis-environment-diagnosis` 仅供操作员使用。
- **内存档位。** 常规档位为 1、2 和 4 GiB。须显式选择 6 GiB 档，并在 OCI 中使用 `sci` 镜像。该档位占用独占租约，另需 1 GiB 可用宿主内存。
- **开发整合包互斥。** `gis-pack-geoai-dev.dspack` 与 `gis-pack-workbench-all.dspack` 互斥，开发授权也不解除此限制。开发实例要求宿主验证 POSIX 私钥属主与权限。
- **遥感与云连接器。** 15 个暂缓开放的遥感领域缺少实际回读证据。两个云连接器与本地整合包分列。Google Earth Engine 是禁用候选。OGC 需单独授权并配置服务，仅验证了通过回环 HTTPS 调用同步 Processes，WPS 尚未验证。
- **容器架构。** `docker/build.py` 接受 `--target-arch amd64|arm64`，并要求相应的 `docker/build-locks/<arch>.json`。缺少 `arm64.json` 时停止 ARM64 构建。
- **硬件验收。** Linux x86_64 已通过端到端验证。失败即拒绝的单元测试覆盖 Windows 私有权限检查、模拟凭据检查，以及缺少构建锁时拒绝 ARM64 构建。Windows 原生 ACL 与凭据处理、macOS 原生桌面与 Keychain 集成、ARM64 容器镜像构建仍待真机验收。

继续参阅[数据展示与制图](visualization-studio.zh.md)、[创造模式](creation-mode.zh.md)、[工作流与交付](workflows.zh.md)、[GeoAI](geoai.zh.md)或[专业领域计算速查](domain-recipes.zh.md)。
