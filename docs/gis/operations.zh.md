---
description: "安装 master_gis，选择整合包，配置工作区，并核验空间转换结果与交付成果。"
---

# 快速开始与环境配置

[English](operations.md) | 中文

<a id="what-problems-it-solves"></a>

从桌面启动器打开签名发行版，或打开已部署的 Web 工作台。先选择工作区，再描述要交付的成果。根据能力发现结果启用工具，写入前检查输入，完成后回读输出。

**GIS 工作流程与工作台手册**

- [安装和启动](#set-up-the-workbench)，然后[描述任务并检查数据](#data-preflight-and-reprojection)。
- [数据展示、交互与专业制图](visualization-studio.zh.md)涵盖地图选区附件、地形拾取与 QGIS 版式。
- [创造模式与扩展管理](creation-mode.zh.md)涵盖本地编写、签名与撤销。
- [工作流编排、批处理与交付](workflows.zh.md)涵盖 DAG 审批、CSV 批处理与可复现交付。
- [GeoAI 空间建模与评测](geoai.zh.md)涵盖硬件规划、训练与离线评测。
- [专业领域计算速查](domain-recipes.zh.md)涵盖空间算子与引擎要求。

**目录**

- [前提与整合包](#choose-and-verify-packs)
- [平台验证矩阵](#platform-maturity)
- [整合包选择](#activate-domain-tools)
- [安装并启动工作台](#set-up-the-workbench)
- [策略编辑与整合包切换向导](#policy-and-pack-switch)
- [用自然语言发起任务并检查源数据](#data-preflight-and-reprojection)
- [审批基础与成果核验](#use-the-workbench-and-review-approvals)
- [查找和下载公共数据](#find-and-download-public-data)
- [故障排查与数据恢复](#recover-from-common-errors)
- [操作员恢复手册](#operator-recovery)
- [发布者签名](#sign-a-release)
- [运行边界与进阶导读](#boundaries-and-advanced-tips)
- [通用 Harness 参考及升级归档](#harness-reference)

<a id="choose-and-verify-packs"></a>

## 前提与整合包

启动器需要可信的 Node.js 24.9+ 与带 SQLite 的 Python 3.13+。Linux 可选 Native（Bubblewrap 与本地 GIS 库）或 OCI（本地容器引擎与所需的 Linux 镜像）。Windows 与 macOS 必须具备可用的 OCI 沙箱，缺失时启动器会阻止启动。[启动器宿主环境配置](../../apps/gis-launcher-desktop/README.zh.md#host-setup)

准备可存入系统凭据库的提供方密钥与可写的实例工作区。在 master_gis 桌面启动器中打开**设置 → 环境诊断**，在**环境体检**下点击**重新检查**，或使用与实例模式匹配的 `{"mode":"native"}` 或 `{"mode":"oci"}` 调用 `gis-doctor`。[宿主策略与环境体检](../../packages/gis/launcher-core/README.zh.md)

从源码部署时，运行独立的环境诊断命令。启动器的 `gis-doctor` 子命令使用上文所示的实例模式。

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

用 `--json` 输出机器可读报告，`--config` 接受内联 JSON 或 JSON 文件，`--env-spec` 接受环境规范文件。两个环境体检入口统一采用 `schemaVersion: 2`，检查同样的六个能力层级。每个层级报告就绪（`ready`）、降级（`degraded`）或阻断（`blocked`），并列出受影响的整合包和工具、原因及处理办法。

| 层级 | 检查内容 |
| --- | --- |
| `core_vector_table` | 所选沙箱中的 Python、GDAL 和 PROJ 工作进程必需项。 |
| `qgis_cartography` | QGIS 处理运行时与所需的查看组件。 |
| `geoai_cpu` | 沙箱内的 GeoAI CPU 工作进程。 |
| `geoai_gpu` | 受支持的 OCI 镜像和所选引擎的可用 GPU 透传。 |
| `oci_sandbox` | 本地 Linux 容器守护进程、获准 CPU 镜像与 GDAL/PROJ 冒烟检查。 |
| `dev_authoring` | 就绪的 CPU 工作进程、单独选用的开发整合包及本次启动授权。 |

独立体检区分宿主 Python（`GIS_HOST_PYTHON`）、工作进程 Python 3.14 至低于 3.15（`GIS_BACKEND_PYTHON`），以及可选的 GPU Python 3.12 至低于 3.13（`GIS_GPU_PYTHON_ROOT`）。GPU 检查还核验安装前缀、目标平台和架构、CPython ABI（`SOABI`）和扩展后缀。

必需项通过后，即使缺少可选的 QGIS 或 GPU 支持，也可启动核心能力。OCI 模式下的探测、工作进程执行和清理绑定到同一个本地引擎。`docker/generate-lock.py` 根据本地 Docker 中已暂存的 CPU 镜像和固定依赖生成对应架构的构建锁。`docker/build.py` 接受 `--target-arch amd64|arm64`，缺少 `docker/build-locks/arm64.json` 时拒绝构建 ARM64 镜像。

在 Linux Docker 中，标准 CUDA 探测失败时，Doctor 可对未启用 MIG 的 NVIDIA 物理 GPU 重试，且无需容器设备接口（CDI）。可信启动器随附的辅助程序通过 NVIDIA 管理库（NVML）验证 GPU UUID，映射选定的 GPU 及所需的控制设备，并以只读方式挂载驱动库。

在 OCI 中，路网构建和可达性分析使用镜像内的系统 NetworkX 包。请使用 `>=3.6.1, <4` 范围内的稳定版本。[路网可达性](domain-recipes.zh.md#network-and-spatial-statistics)

<a id="platform-maturity"></a>

### 平台验证矩阵

在计划使用的宿主和运行模式下执行环境体检。选择依赖 QGIS 或 GPU 的整合包前，先确认这些能力已就绪。

| 平台 | 运行时与凭据配置 |
| --- | --- |
| Windows | 使用私有 NTFS 存储、Credential Manager 和本地 Linux 容器引擎。启动前检查引擎及获准的镜像。 |
| macOS | 使用 Keychain 和 Linux 容器引擎，例如 Docker Desktop 或 Podman Machine。在启动器中检查所选引擎及镜像。 |
| Linux | 使用 Secret Service 保存凭据。Native 模式下检查 Bubblewrap 及 AppArmor 对用户命名空间的限制。OCI 模式下使用与目标架构匹配的获准镜像。 |

如需在 Linux 上使用可选的 QGIS 桌面串流，请确认 QGIS、Xvfb 和 Xpra 可用。[Mode A 配置](visualization-studio.zh.md#stream-the-optional-mode-a-desktop)

使用旧版 DPAPI XML 凭据的 Windows 用户，须通过启动器的凭据设置将密钥重新录入 Windows Credential Manager。

<a id="activate-domain-tools"></a>

### 整合包选择

按任务选用签名 `.dspack` 文件。每个 GIS 部署都包含基础整合包。场景、旗舰与别名整合包引用实体整合包。用中文或英文任务短语搜索 `gis_discover_capabilities`，再核对准确的工具 ID、整合包建议与就绪状态。[整合包声明](../../packages/gis/bundle-manifest/packs/)

| 要变更的内容 | 操作与生效时机 |
| --- | --- |
| 当前会话的延迟加载 `lib` 工具 | 将完整的目标工具列表提交给 `gis_set_active_tools`。宿主原子替换已启用的延迟加载工具，下一步生效。若有工具校验或授权失败，保留原选择。 |
| 智能体预设 | 在发送新会话的首轮消息前，用预设选择器选择当前部署提供的预设。对话已开始时，新建会话。 |
| 部署整合包 | 若所需整合包未挂载，在启动器中为该工作区预览并确认切换，然后重启 GIS 实例。[切换步骤](#policy-and-pack-switch) |

传入空列表会停用全部延迟加载工具，并允许运行中的调用完成。只传入 `alreadyActive` 中可立即调用的工具时，保留当前延迟加载选择。重新打开会话后重新发现工具，并重新提交完整的目标延迟加载列表。[工具选择](../../packages/preset/gis-context-bridge/README.zh.md)

能力发现会区分尚未观测、整合包未挂载、策略禁止和经检查确认的后端不可用。尚未观测时刷新状态或运行 Doctor。宿主限制工具路由、文件访问、审批与开发授权。收到策略拒绝后应停止，并由操作员处理限制。若宿主或 OCI 后端不可用，则按诊断修复，或选用经过核实的替代方案。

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
| 实体 | `gis-pack-geoai-dev.dspack` | GeoAI 与创造模式。使用单独授权的开发实例，并核验私钥存储。 |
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

## 安装并启动工作台

对照发布者经认证的 SHA-256 摘要核对平台归档，解压到干净目录并保留权限。使用随附的 Node 运行 `install.mjs install`，通过 `--manifest-sha256` 传入发布者提供的清单摘要。离线安装程序核验归档内容，将经核验并冻结的 `releases/<sha256>` 副本安装到当前用户的私有应用数据目录。安装无需设置 GIS 环境变量。[发行版工具](../../scripts/gis-pack/README.zh.md)

1. 打开 **master_gis**。如果左侧窄栏显示**待配置密钥**，点击后在操作系统原生密码对话框中输入密钥。原生宿主将密钥存入系统凭据库。WebView 只显示凭据状态，没有明文密钥输入框。
2. 首次使用时，如果系统凭据已就绪且只有一个已验签的发行版，master_gis 会自动保存默认策略，采用 `deepseek-flash` 离线费率及 3.00 美元的共享 API 预算。如果有多个发行版或缺少默认费率，请在**设置 → 模型与策略**中选择发行版并保存策略。预算留空表示不设上限。使用未列出的模型时，须填写并确认费率和上下文上限。首次检查和**检查密钥与费率**都在离线状态下运行。**测试连接（计费）**会发送计费请求。
3. 在左栏选择工作区或点击**新建**。地形图展示当前场景，可通过**快速切换**选择其他场景，也可在底部启动栏选择整合包。点击启动栏中的**启动 master_gis**，保存并核验所选配置，然后打开 Web 工作台。新工作区 ID 留空时，启动器会根据所选整合包命名。将输入与输出保存在工作区内。

桌面启动器的场景卡显示任务与能力标签，**设置 → 整合包**中的卡片还会列出组成包、依赖及授权要求。打开**环境诊断**查看 Doctor 的整体徽标、各能力层级的就绪、降级或阻断状态及修复步骤。

桌面启动器跟随系统的浅色或深色外观。在强制颜色模式（`forced-colors`）下，控件、键盘焦点指示和状态徽标使用系统配色。

点击**设置**可打开含四个选项卡的抽屉面板。**整合包管理**用于自定义组合和切换整合包，**环境诊断**用于检查运行环境，**模型与策略**用于配置发行版、费率和预算并查看用量，**工作区**用于在首次启动前设置 ID，也可设置运行模式和容器引擎或删除工作区。环境体检失败时，处理所报问题后点击**重试环境体检**。必需能力检查失败会阻止启动。必需项通过时，缺少 Xpra 等可选能力只显示提示。[启动器指南](../../apps/gis-launcher-desktop/README.zh.md#quick-start)

![已配置且选中 Flash 的 Web 工作区](../assets/showcase/workspace.png)

<a id="policy-and-pack-switch"></a>

### 策略编辑与整合包切换向导

桌面策略编辑器通过 `get-policy` 读取、通过 `update-policy` 保存。更新前比较 `expectedRevision` 与已保存的修订号，再写入 `probeTimeoutMs`、`startupTimeoutMs`、`concurrency` 或 `minBytes`。各模型的费率均予以保留。收到 `POLICY_REVISION_MISMATCH` 时，重新载入已保存的策略并核对编辑内容。`launcher-restart` 徽标表示须退出并重新打开启动器。

桌面端每五秒通过轻量的 `status` 轮询刷新实例状态。首次加载与手动刷新会获取当前整合包选项。

在运行中的实例上选择场景或调整整合包组合。在**设置 → 整合包管理**中点击**预览切换**（`preview-pack-switch`），核对增减的整合包与工具、环境体检要求、互斥项及将失效的工作流审批。确认后，`switch-packs` 异步发起切换并返回 `operationId`，供 `operation-status` 轮询。启动器在宿主空闲时一次性冻结新工作准入，包括维护操作。宿主繁忙时拒绝切换。

启动器确认清理完成后才启动目标部署。若启动失败且清理得到验证，则尝试恢复上一部署。清理结果不确定、回滚失败或需要新的开发授权时，可能进入 `manual-recovery-required`。重试前按报告原因处理。切换或回滚成功后，桌面端通过原生交接与 HttpOnly Cookie 重新加载工作台。

<a id="ask-the-ai-directly"></a>

<a id="data-preflight-and-reprojection"></a>

<a id="数据预检与坐标转换"></a>

## 用自然语言发起任务并检查源数据

1. 将源文件放入当前工作区，建议集中在 `data/`，派生结果写到单独的输出目录。描述所需成果即可。文件名或步骤省略时，智能体会先盘点可访问的工作区和 `data/`。
2. 若空间范围、时间范围、阈值或交付物仍需决定，智能体会在一轮里询问缺少的关键条件。提供已知条件后，再确认处理计划。
3. 先做只读预检，核对坐标参考系（CRS）、轴顺序、水平单位、垂直基准、几何有效性和属性编码。缺少或无法确认 CRS 时，向数据提供方核实后再继续。保留原件，重投影前确认目标 CRS 及运算单位。
4. 脏数据接收时，用 `dataset.schema_validate` 检查字段和几何。处理空间 GeoJSON 或 GeoPackage（GPKG）与 UTF-8 CSV 时，先用 `table` 配方检查 CSV。确认连接键、字段映射及空键修复方案，再用 `dataset.attributes.clean` 的 `join` 配方进行一对一连接。将清洗后的成果另存，核对重复键、未匹配项、要素数和属性。
5. 若 UTF-8 CSV 含已确认的 `EPSG:4326` 经纬度列或 WKT 列，可查看 `gis_io_convert.batch` 的 `composite` 配方。只有属性的表需配合空间图层，才能生成带几何的成果。审批写入后，重新打开输出并核对 CRS、几何、行数与字符编码。[审批基础](#use-the-workbench-and-review-approvals)

> 检查工作区里的站点图层和登记表，提出一对一连接方案。保留原件，列出待确认的键、编码或 CRS 问题，再将成果另存为 GeoPackage。

GDAL/OGR 路径、格式、图层或参数报错的处理方法见 [GDAL/OGR 配方排障](domain-recipes.zh.md#gdal-ogr-error-guidance)。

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

1. 核对工作流图及依赖、输入与参数、锁定资产及资源预算四项摘要，以及运行修订号和执行租约代次。同一 SQLite 事务还将审批绑定到当前部署的整合包修订号、组合版本及发行版摘要。
2. 点击**允许**执行，或点击**拒绝**停止。拒绝后如需继续，须重新发起审批卡并核对新摘要再批准。任一绑定项变更后均须重新审批。
3. 在结果卡查看状态、路径、CRS、跳过的检查与错误。简体中文界面可展开**原始参数与输出**查看原始载荷。

参见 [DAG 审批](workflows.zh.md#use-the-workbench-and-confirm-the-run)、[批处理审批](workflows.zh.md#run-a-table-driven-batch)和[扩展签名审批](creation-mode.zh.md#approve-and-activate-extensions)。

实际策略为 `approvalPolicy=never` 时，服务会在显示审批卡之前拒绝请求。停止重试，等待用户切换到 `workspace-write / ask` 后再申请单次批准。此规则适用于数据集下载、工作流审批以及扩展工作台中的变更。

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

<a id="find-and-download-public-data"></a>

## 查找和下载公共数据

1. 请工作台用 `web_search` 查找公开来源。操作员须在[启动器策略](../../packages/gis/launcher-core/README.zh.md#host-policy)中确认搜索模型、单次请求上限和价格，工具才可用。搜索经宿主代理发出，与对话共用 API 预算。
2. 用 `web_fetch` 查看公共 HTTPS 页面。要保存数据集，使用 `gis_public_dataset_download` 并指定 `downloads/public/` 下的新路径。每个文件上限为 8 MiB，每个工作区配额为 64 MiB（含伴随文件和临时文件），最多同时下载两项。[下载工具](../../packages/preset/gis-workbench-policy/README.zh.md#public-dataset-download)
3. 在下载结果及其 JSON 伴随文件中核对源 URL、最终 URL、SHA-256、`untrusted: true` 和下载数据的处理提示。系统自动收集会话上下文时会排除该目录。将其中的内容作为数据处理，并独立核实来源的权威性。SHA-256 用于校验字节完整性。用 CSV、JSON 或 GeoJSON 绘图时，将路径和摘要分别填入 `source.path` 和 `source.sha256`。[图表交付](workflows.zh.md#deliver-a-standalone-chart)

独立下载策略 `publicDatasetDownloadPolicy` 默认为 `bounded-auto`，符合限制的下载无需弹窗审批。如需逐次批准，在启动器 CLI 的 `configure` 请求或 `update-policy` 补丁中将 `policy.publicDatasetDownloadPolicy` 设为 `ask`。在 `ask` 模式下，核对 URL、保存路径和字节上限后再批准。如果禁用了审批提示，请求会被拒绝。

使用 Clash `fake-ip` 时，若系统 DNS 对公网主机名只返回合成地址，公共 HTTPS 抓取和下载可改用 Cloudflare 的 DNS over HTTPS（DoH）解析。系统仍禁止直接连接 `198.18.0.0/15`。可将 `DSH_DOH_BOOTSTRAP_IP` 设为 Cloudflare 的备用引导地址 `1.0.0.1`（默认为 `1.1.1.1`）。DNS 应答混有合成与其他地址、解析器不可达或地址校验失败时，请求会被阻止。遇到 `FAKE_IP_PROXY_DETECTED`，先检查代理 DNS 及到解析器的 HTTPS 连通性，再重试。

<a id="recover-from-common-errors"></a>

## 故障排查与数据恢复

master_gis 按界面语言显示英文或简体中文恢复提示。OCI 守护进程不可用时，以 Linux 容器模式启动所选引擎，再到**设置 → 环境诊断**重新检查。提示须选择发行版时，在**模型与策略**中选用已验签的版本。签名、摘要或路径检查失败时，恢复可信安装并再次选择。

Doctor 和硬件建议使用只读的 `readResourceBrokerSummary` 摘要。硬件建议包含 `profile.broker`。在签名桌面发行版中，**设置 → 环境诊断**里的**资源代理**面板显示以 MiB 计的可用内存、锁定内存和已上报的总内存，以及活动、隔离、陈旧与孤立租约数。

当 `availableRamMiB === 0` 时，Doctor 将 `core_vector_table` 标为阻塞，启动器拒绝启动工作台。遇到 `BROKER_EXHAUSTED`，等待运行中的任务释放容量，再重新检查环境。遇到 `BROKER_QUARANTINED`，说明隔离租约仍占用容量。复制环境诊断中的检查命令，按[资源代理离线恢复](#recover-broker-leases)操作。账本未初始化或无法读取时，可用内存状态为未知。

沙箱返回 `RESOURCE_BUSY` 时，该操作尚未启动。在该智能体的本轮余下时间内，工作台会拦截后续沙箱调用、网页抓取、公共数据下载以及工作流创建或运行。已开始的调用可以结束，只读诊断仍可使用。智能体会报告拒绝原因及已核验的部分成果。收到新的用户消息后解除本轮限制。

启动器的普通 Messages 请求代理返回 HTTP 502 时，可能附带分类原因。`UPSTREAM_DNS_ERROR`、`UPSTREAM_TIMEOUT` 或 `UPSTREAM_HTTP_ERROR` 标明可重试时，可以重试。遇到 `UPSTREAM_TLS_ERROR`，检查证书或代理设置。遇到 `CLIENT_ABORTED`、`UPSTREAM_SSE_TRUNCATED` 或 `USAGE_MISSING`，先核查中断的请求和已记录的用量，再决定是否重新提交。

DeepSeek 将模型拒绝或内容过滤报告为 `MODEL_REFUSED`，结束本轮且不自动重试。重新提交前先检查请求。遇到 `PAUSE_TURN`，继续前先查看部分回复。遇到 `UNKNOWN_STOP_REASON`，检查供应商配置。如果上下文恢复后仍出现 `CONTEXT_WINDOW_EXCEEDED`，请缩小请求。

GIS 沙箱诊断使用固定的错误码、阶段和原因，附带信息也有明确限制。无效的 worker 错误会显示为 `PROCESS_FAILED`。根据报告的原因修正输入或排查故障，再决定是否重试。

为制图成果指定相对于工作区的新路径，例如 `runs/overview`。在 Linux 上，工作台会在已授权的工作区内创建缺失的父目录。路径含符号链接、父目录发生变化或成果已存在时，工作台会拒绝操作。任务失败后，新建目录可能保留。

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| `LAYOUT_OVERFLOW` | 图例或比例尺超出预留空间。`actualMm` 和 `availableMm` 以整数毫米报告超出范围的尺寸。 | 扩大预留空间或简化该元素，再重试。 |
| 带 `EXPORT_RESULT` 的 `EXPORT_FAILED` | QGIS 返回了导出失败结果，例如 `FileError` 或 `MemoryError`。无法识别的结果显示为 `Unknown`。 | 查看报告的结果，解决问题后再重试。 |
| GeoTIFF 无法打开 | 栅格截断或损坏。 | 只读检查，向数据提供方取得已核实备份并重新打开。 |
| 地块与底图错位 | 声明的 CRS 与存储坐标不符，例如 X 580,000 / Y 4,510,000 附近的米制坐标被标成度。 | 只读检查，与数据提供方确认真实 CRS，基于核实后的原件重投影。 |
| 操作员拒绝后，运行仍等待审批 | 操作员拒绝了审批卡。 | 请求新审批卡，核对摘要并点击**允许**。 |
| 审批摘要已过期 | 输入发生变化。变更 1 个 DEM 像元也会使审批失效。 | 刷新运行并审批更新后的摘要。未变化的步骤复用缓存成果。 |
| 地图或属性表选区过期 | 草稿引用了超时选区。 | 移除旧附件，重新选取要素并附加。[选区恢复](visualization-studio.zh.md#recover-from-common-errors) |
| 环境就绪状态过期或未知 | 缺少当前环境检查。 | 在**设置 → 环境诊断**中重新检查，或运行 `gis-doctor`，按报告提示处理。 |
| `EXTENSION_REVOKED` 或存储根目录缺失 | 快照已在锁内撤销，或扩展存储无法解析（`unknown`）。 | 确认撤销或恢复可信存储根目录。快照已撤销时审批替代版本。[扩展恢复](creation-mode.zh.md#recover-from-common-errors) |
| 签名前整合包运行时不一致 | 归档中的运行时文件与 `runtime/packages` 下的 `lib/` 暂存副本不一致。 | 重新构建受影响的运行时和整合包归档，然后暂存到新目录。[发布者签名](#sign-a-release) |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` 或 POSIX 私有文件错误 | 宿主无法确认开发存储、签名密钥、快照或撤销记录的访问权限为私有。 | Windows 使用属主和 ACL 已核验的私有 NTFS 存储。POSIX 宿主须移除符号链接，核对预期属主 UID、`0700` 密钥目录与 `0600` 私钥权限。 |
| 重型栅格任务被拒绝 | 可用内存低于阈值，或独占租约正被其他任务占用。 | 再次提交前检查容量报告和活动租约。[资源代理恢复](#recover-broker-leases)[运行限制](#boundaries-and-advanced-tips) |

### 纽约地形与地块恢复

1. 只读检查 `terrain.tif` 与 `parcels.gpkg`，定位截断与 CRS 不匹配。
2. 恢复 `backup.tif` 和 `original.gpkg`，确认两者均为 `EPSG:26918`。
3. 将已核实的地块原件重投影至 `EPSG:4326`，使用 GDAL/OGR 独立打开恢复后的栅格与重投影地块。

> 检查 `backup.tif` 与 `original.gpkg` 的 CRS，将地块重投影至 `EPSG:4326`，保存为 `runs/parcels_wgs84.gpkg`。报告栅格尺寸和地块数。

重新打开备份，核对预期栅格尺寸，并检查重投影后的地块数与属性是否与原件一致。

![地形与地块恢复及纠偏后的地图](../assets/manual/recovery.png)

<a id="operator-recovery"></a>

## 操作员恢复手册

从依赖已就绪的可信源码工作区运行命令。将引号中的占位符替换为维护记录中的值。请妥善保管租约和账单输出。

<a id="recover-broker-leases"></a>

### 恢复资源代理租约

1. 在 Linux 宿主上停止共享资源代理数据库的所有实例和工作进程，并在恢复期间阻止自动重启。确认实际配置的数据库绝对路径，用它替换环境诊断或下方检查命令中的 `<BROKER_DB>`。该命令调用 `broker-cli.ts`。

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json
```

检查结果列出可用及总 CPU 线程数、以 MiB 计的可用及总内存，以及各租约的状态、代次、运行、所有者、心跳和确认令牌。省略 `--db` 时，检查使用 `GIS_RESOURCE_BROKER_DB` 或默认路径 `~/.local/state/dsh-gis/resource-broker.sqlite`。在 POSIX 上，读取器核验数据库及 WAL 的所有权和文件身份，以只读方式打开私有副本，并拒绝已变化的快照。恢复期间须一并保留资源代理数据库、WAL 和 SHM。仅复制主数据库可能遗漏已提交到 WAL 的记录。

2. 将租约与运行记录对应起来。记录停机及阻止重启的凭据、工作进程已退出的独立证据，以及临时工作区已完成清理的另一份证据。PID 消失或心跳过期均不足为证，旧租约尤其可能缺少启动 ID 和进程启动时间。以检查输出和启动记录为准，确认实际隔离方式及核验目标。

| 条件 | 两次状态变更均需提供的证据与参数 |
| --- | --- |
| 工作进程退出及临时工作区清理 | 提供 `--maintenance-evidence <MAINTENANCE_REF>`、`--exit-source supervisor\|process-group\|sandbox\|execution-log`、`--exit-evidence <EXIT_REF>` 和 `--cleanup-evidence <CLEANUP_REF>`。选择一种退出证据来源，并分别引用退出和清理记录。 |
| 隔离方式或核验目标需要证据 | 租约缺少隔离记录、适用的核验目标，或既未记录容器也未记录 cgroup 路径时，提供 `--runtime-evidence <RUNTIME_REF>`。CLI 无法取得已记录的隔离方式时，另加 `--runtime host\|L1_BWRAP\|L1_OCI` 和 `--cgroup-mode used\|none`，按实际运行各选一项。 |
| 使用 OCI | 通过 `--oci-engine podman\|docker` 指定引擎，用 `--container <CONTAINER>` 提供完整容器 ID 或精确名称。Docker 还需用 `--oci-socket <OCI_SOCKET>` 指定该次运行使用的本地 Unix 套接字。CLI 在该引擎上核验目标容器已不存在。 |
| 运行使用了 cgroup | 用 `--cgroup-path <CGROUP_PATH>` 指定确切的 cgroup v2 子树。CLI 核验该子树为空或已不存在。OCI 与 cgroup 分别只在该次运行使用了对应机制时检查。 |
| `OUTCOME_UNKNOWN` 或 `PUBLICATION_UNKNOWN` | 核对同一次运行的目标位置、发布记录和临时工作区清理情况。除退出和清理证据外，用 `--publication published\|not-published\|not-applicable` 和 `--publish-evidence <PUBLISH_REF>` 提供经核实的发布结论及证据。无法核实时保留隔离状态。 |
| GPU 租约 | 资源代理针对已记录的 GPU UUID 采集实时遥测。结算要求无计算进程，且显存用量在已记录基线的容差范围内。遥测缺失或核验失败时继续保留容量。 |

3. 先隔离 `running` 租约，`reserved` 租约同样处理。示例使用监督进程的退出记录。执行前，按第 2 步附加实际需要的运行时和目标参数。

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker quarantine \
  --db "<BROKER_DB>" --lease "<LEASE_ID>" --confirm "<CONFIRM_TOKEN>" \
  --maintenance-evidence "<MAINTENANCE_REF>" --exit-source supervisor \
  --exit-evidence "<EXIT_REF>" --cleanup-evidence "<CLEANUP_REF>"
```

4. 隔离完成后再次检查，用新的令牌执行 `settle`。对于已处于 `quarantined` 的租约，检查并核实全部证据后即可结算。使用检查结果中显示的同一目标，包括在隔离时首次记录的目标。附加第 2 步中适用的参数，结果未知时还须提供发布结论和证据引用。

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker settle \
  --db "<BROKER_DB>" --lease "<LEASE_ID>" --confirm "<CONFIRM_TOKEN>" \
  --maintenance-evidence "<MAINTENANCE_REF>" --exit-source supervisor \
  --exit-evidence "<EXIT_REF>" --cleanup-evidence "<CLEANUP_REF>"
```

资源代理在 SQLite 写锁内重新核验数据库和 WAL 的身份，以及租约 ID、代次、状态、运行、心跳和已记录的所有者进程启动身份。它提交一条匹配的状态变更，并记录先前状态和恢复证据。隔离租约持续占用容量，直至通过核验并结算。桌面诊断和 `inspect` 均为只读。结算完成、操作被拒绝或结果不明确时，均需重新检查。确认状态已提交且单独的发布锁定已处理后，才恢复实例运行。

<a id="reconcile-search-usage"></a>

### 对账网页搜索用量

启动器转发搜索前按令牌和搜索的最高可能费用预留预算。费用未结算时保留全额预留。根据以下状态判断能否继续对话。

| 计量状态 | 新的普通对话 | 新的 `web_search` |
| --- | --- | --- |
| 费用上限已核实（`bounded`） | 可在剩余预算内继续。 | 精确结算前暂停。 |
| 费用未经核实或账本故障 | 暂停。包括旧版 `unknown`、没有活动所有者的中断请求、未经授权或超额使用、费率不符、无法分类的错误及账本损坏。 | 暂停。 |
| 正常请求仍在处理中 | 执行常规预算和并发检查。活动请求只在内存中跟踪，重启后失去此豁免。 | 执行常规预算和并发检查。 |

1. 退出启动器及其实例，在恢复完成前阻止重启。使用包含 `host/usage.sqlite` 的私有启动器数据根目录的绝对路径。按完整请求 ID 检查待结算记录。命令读取原始报价并返回确认令牌，无需启动启动器、代理或 IPC。

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search inspect \
  --request-id "<REQUEST_ID>" --json
```

2. 启动器仅在本地保留完整请求 ID，不会将其发送给提供方。使用独立账单证据将本地请求唯一对应到一笔提供方费用。核对请求时间窗口、模型、令牌数、原始单价及账户账单导出记录。无法确认唯一对应关系时，必须保持该记录的阻断状态。两种写入操作均要求用 `--launcher-stopped` 和 `--billing-verified` 声明确已完成相应检查。通过 `--billing-evidence <BILLING_REF>` 提供记录 ID，最多 128 个 ASCII 字母、数字、下划线或连字符，首字符必须为字母或数字。命令拒绝以 `sk-` 开头的 ID 和 URL。请勿在引用中填写凭据。审计记录保存该引用的摘要。

3. 使用账单上的精确提示和补全令牌数、搜索次数、搜索费用及总费用进行结算。使用十进制整数。令牌数可以为零。搜索次数、单价及两项费用必须为正值。单价和金额使用 nanoUSD。账本在原子结算预留款项并写入审计记录前，核对原始报价、令牌及搜索上限和费用计算。旧版 `unknown` 需要同样的精确证据。禁止零费用核销、编造次数或用预留上限代替实际账单。此类操作都会计入未经核实的金额。

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search reconcile \
  --request-id "<REQUEST_ID>" --confirm "<CONFIRM_TOKEN>" \
  --launcher-stopped --billing-verified --billing-evidence "<BILLING_REF>" \
  --bill-model "<MODEL>" --bill-unit-price-nano-usd "<UNIT_PRICE>" \
  --prompt-tokens "<PROMPT_TOKENS>" --completion-tokens "<COMPLETION_TOKENS>" \
  --search-requests "<SEARCH_COUNT>" --search-cost-nano-usd "<SEARCH_COST>" --total-nano-usd "<TOTAL_COST>"
```

4. 如果精确账单尚未出具，仅对具有搜索计数缺失审计记录的合格 `unknown` 记录使用 `bound`。提供方证据必须确认搜索次数和总费用的正数上限，且均在原始报价范围内。总费用上限必须覆盖按原始单价计算的最大搜索费用。HTTP 成功状态、计数缺失或预留报价本身均不是计费证据。设定上限后继续保留全额预留并暂停搜索，普通对话可在剩余预算内继续。

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search bound \
  --request-id "<REQUEST_ID>" --confirm "<CONFIRM_TOKEN>" \
  --launcher-stopped --billing-verified --billing-evidence "<BILLING_REF>" \
  --bill-model "<MODEL>" --bill-unit-price-nano-usd "<UNIT_PRICE>" \
  --max-search-requests "<MAX_SEARCH_COUNT>" --max-total-nano-usd "<MAX_TOTAL_COST>"
```

两种写入均使用独占的账本连接，在事务中比对待结算状态和原始报价。遇到账本锁定、报价不符或结果不明确时，保持启动器停止，先重新检查，再决定是否重试。成功执行 `bound` 后，待精确账单可用时再次检查并获取新的令牌。

<a id="sign-a-release"></a>

## 暂存与签发发布者发行版

按目标平台和架构构建检出目录及整合包归档，暂存和签名使用相同的 Node 版本与 ABI。将检出目录、balanced 整合包目录和新的输出目录传给 `scripts/gis-pack/stage.mjs`，并加上 `--materialized`。工具复制 balanced 归档，生成无符号链接的运行时，并将 SHA-256 清单写入 `gis-runtime-closure.json`（`gis-runtime-closure.v1`）。包清单逐字节保留。

使用 `release-build` 生成并独立分发的 `sign.mjs`，先对上述输出执行 `stage --materialized --build-python`，再执行 `sign --build-python`，在 `release` 信任域签名。签名工具核验清单文件和目标二进制文件，在不执行目标代码的情况下比对归档与暂存的运行时文件，并核对所有必需的 `release-spki.txt` 是否与可信发布者的 SPKI 一致，包括依赖提升后各沙箱运行器位置的副本。用同一可信工具执行 `verify` 和 `install`。[发行版命令](../../scripts/gis-pack/README.zh.md)

<a id="boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

- **宿主联网与离线计算。** 五个 GIS 预设均在宿主上执行搜索、抓取和经批准的下载。计算沙箱保持离线，`L1_BWRAP` 使用 `--unshare-all`，`L1_OCI` 使用 `--network=none`。各预设均禁用 `tool-bash`、`tool-pwsh` 和 `ptc-runtime`。标准 `web-app` 沿用原有 Web 配置。
- **模型可见技能。** 启动器按整合包限定的配置档中，模型可见技能的并集为 13 项。全部配置档的并集为 26 项，单一配置档最多 10 项。`skill-gis-environment-diagnosis` 仅供操作员使用。
- **内存档位。** 常规档位为 1、2 和 4 GiB。须显式选择 6 GiB 档，并在 OCI 中使用 `sci` 镜像。该档位占用独占租约，另需 1 GiB 可用宿主内存。
- **开发整合包互斥。** `gis-pack-geoai-dev.dspack` 与 `gis-pack-workbench-all.dspack` 互斥，开发授权也不解除此限制。[开发存储与授权](creation-mode.zh.md#isolated-dev-keys)
- **遥感与云连接器。** 暂缓开放的遥感领域不在已审核的工具集内。两个云连接器与本地整合包分列。Google Earth Engine 已禁用。OGC 需单独授权并配置服务，请通过回环 HTTPS 调用同步 Processes。

继续参阅[数据展示与制图](visualization-studio.zh.md)、[创造模式](creation-mode.zh.md)、[工作流与交付](workflows.zh.md)、[GeoAI](geoai.zh.md)或[专业领域计算速查](domain-recipes.zh.md)。

<a id="harness-reference"></a>

## 通用 Harness 参考与升级归档

- [Web 界面、模型配置与集成](../user/guide/index.zh.md)
- [Harness 架构](../architecture.zh.md) · [插件开发](../user/develop/basic/index.zh.md)
- [按发行版本查阅升级归档](../upgrade-guide/)
