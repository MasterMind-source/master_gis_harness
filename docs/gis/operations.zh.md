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
- [平台验证矩阵](#platform-maturity)
- [整合包选择](#activate-domain-tools)
- [安装并启动工作台](#set-up-the-workbench)
- [策略编辑与整合包切换向导](#policy-and-pack-switch)
- [暂存与签发发布者发行版](#sign-a-release)
- [数据预检与坐标转换](#data-preflight-and-reprojection)
- [审批基础与成果核验](#use-the-workbench-and-review-approvals)
- [查找和下载公共数据](#find-and-download-public-data)
- [故障排查与数据恢复](#recover-from-common-errors)
- [运行边界与进阶导读](#boundaries-and-advanced-tips)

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

按任务选用签名 `.dspack` 文件。GIS 工具默认未加载，由工作台从已授权组合中按需发现并挂载。每个 GIS 组合均包含基础整合包。场景、旗舰与别名整合包引用实体整合包。选用后工具可被发现，宿主还需单独授予文件访问权限并配置所需引擎。[整合包声明](../../packages/gis/bundle-manifest/packs/)

`gis_set_active_tools` 接受完整的目标延迟加载工具名称列表，并原子替换当前选择。宿主在加载后、提交变更前重新核对每个所请求工具的路由授权。任一工具校验、准备或授权失败时，原选择继续生效。替换成功后，新选择从下一步起可用。传入空列表会撤销所有专题工具，并等待正在运行的调用完成。

拒绝时返回 `UNAVAILABLE`，包含 `unavailableTools`、`suggestedPacks` 和 `guidance`。列出的工具附带原因，例如 `UNKNOWN_TOOL_NAME`、`NOT_DEFERRED_IN_PROFILE`、`ROUTE_DENIED` 或通用的 `UNAVAILABLE`。整合包建议指明官方库目录中的归属，安装和就绪状态须另行核实。用 `gis_discover_capabilities` 核对准确名称与当前可用性。仅在修正完整列表或可用性变更后重试。[工具选择](../../packages/preset/gis-context-bridge/README.zh.md)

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

点击**设置**可打开含四个选项卡的抽屉面板。**整合包管理**用于自定义组合和切换整合包，**环境诊断**用于检查运行环境，**模型与策略**用于配置发行版、费率和预算并查看用量，**工作区**用于在首次启动前设置 ID，也可设置运行模式和容器引擎或删除工作区。环境体检失败时，处理所报问题后点击**重试环境体检**。必需能力检查失败会阻止启动。必需项通过时，缺少 Xpra 等可选能力只显示提示。[启动器指南](../../apps/gis-launcher-desktop/README.zh.md#quick-start)

![已配置且选中 Flash 的 Web 工作区](../assets/showcase/workspace.png)

<a id="policy-and-pack-switch"></a>

### 策略编辑与整合包切换向导

桌面策略编辑器通过 `get-policy` 读取、通过 `update-policy` 保存。更新前比较 `expectedRevision` 与已保存的修订号，再写入 `probeTimeoutMs`、`startupTimeoutMs`、`concurrency` 或 `minBytes`。各模型的费率均予以保留。收到 `POLICY_REVISION_MISMATCH` 时，重新载入已保存的策略并核对编辑内容。`launcher-restart` 徽标表示须退出并重新打开启动器。

桌面端每五秒通过轻量的 `status` 轮询刷新实例状态。首次加载与手动刷新会获取当前整合包选项。

在运行中的实例上选择场景或调整整合包组合。在**设置 → 整合包管理**中点击**预览切换**（`preview-pack-switch`），核对增减的整合包与工具、环境体检要求、互斥项及将失效的工作流审批。确认后，`switch-packs` 异步发起切换并返回 `operationId`，供 `operation-status` 轮询。启动器在宿主空闲时一次性冻结新工作准入，包括维护操作。宿主繁忙时拒绝切换。

启动器确认清理完成后才启动目标部署。若启动失败且清理得到验证，则尝试恢复上一部署。清理结果不确定、回滚失败或需要新的开发授权时，可能进入 `manual-recovery-required`。重试前按报告原因处理。切换或回滚成功后，桌面端通过原生交接与 HttpOnly Cookie 重新加载工作台。

<a id="sign-a-release"></a>

### 暂存与签发发布者发行版

按目标平台和架构构建检出目录及整合包归档，暂存和签名使用相同的 Node 版本与 ABI。将检出目录、balanced 整合包目录和新的输出目录传给 `scripts/gis-pack/stage.mjs`，并加上 `--materialized`。工具复制 balanced 归档，生成无符号链接的运行时，并将 SHA-256 清单写入 `gis-runtime-closure.json`（`gis-runtime-closure.v1`）。包清单逐字节保留。

使用 `release-build` 生成并独立分发的 `sign.mjs`，先对上述输出执行 `stage --materialized --build-python`，再执行 `sign --build-python`，在 `release` 信任域签名。签名工具核验清单文件和目标二进制文件，在不执行目标代码的情况下比对归档与暂存的运行时文件，并核对所有必需的 `release-spki.txt` 是否与可信发布者的 SPKI 一致，包括依赖提升后各沙箱运行器位置的副本。用同一可信工具执行 `verify` 和 `install`。[发行版命令](../../scripts/gis-pack/README.zh.md)

<a id="ask-the-ai-directly"></a>

<a id="data-preflight-and-reprojection"></a>

## 数据预检与坐标转换

1. 将源文件放入工作区，与输出目录分开存放。
2. 先执行只读 CRS 与几何预检。坐标系标注有疑问时，先向数据提供方核实再写入。
3. 发送转换指令，执行前核对审批卡。[审批基础](#use-the-workbench-and-review-approvals)
4. 使用独立读取工具重开成果，核对 CRS、要素数、几何有效性与 UTF-8 属性。编辑后关闭 GeoPackage，缓冲与面积计算使用米制投影 CRS。

> 检查入口点、洪水面和 DEM 的坐标参考系。将两个矢量图层分别另存为 `EPSG:4326`，并报告输出路径。

**预期结果。** 两份 `EPSG:4326` 副本均可独立打开，包含 3 个有效入口点和 1 个有效洪水面，中文属性完整保留。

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

<a id="find-and-download-public-data"></a>

## 查找和下载公共数据

1. 请工作台用 `web_search` 查找公开来源。操作员须在[启动器策略](../../packages/gis/launcher-core/README.zh.md#host-policy)中确认搜索模型、单次请求上限和价格，工具才可用。搜索经宿主代理发出，与对话共用 API 预算。
2. 用 `web_fetch` 查看公共 HTTPS 页面。要保存源文件，请调用 `gis_public_dataset_download`，核对 URL、工作区保存路径和字节上限后授予单次批准。[下载工具](../../packages/preset/gis-workbench-policy/README.zh.md#usage)会保存文件及包含源 URL 和 SHA-256 摘要的 JSON 伴随文件。
3. 绘制[统计图表](../../packages/gis/map-statistics/README.zh.md#usage)时，选用兼容的 CSV、JSON 或 GeoJSON 文件，将下载路径填入 `source.path`，将记录中的摘要填入 `source.sha256`。图表工具校验源文件字节并离线渲染。

<a id="recover-from-common-errors"></a>

## 故障排查与数据恢复

master_gis 按界面语言显示英文或简体中文恢复提示。OCI 守护进程不可用时，以 Linux 容器模式启动所选引擎，再到**设置 → 环境诊断**重新检查。提示须选择发行版时，在**模型与策略**中选用已验签的版本。签名、摘要或路径检查失败时，恢复可信安装并再次选择。

| 现象或错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| GeoTIFF 无法打开 | 栅格截断或损坏。 | 只读检查，向数据提供方取得已核实备份并重新打开。 |
| 地块与底图错位 | 声明的 CRS 与存储坐标不符，例如 X 580,000 / Y 4,510,000 附近的米制坐标被标成度。 | 只读检查，与数据提供方确认真实 CRS，基于核实后的原件重投影。 |
| 运行仍在等待审批 | 上一次确认被拒绝。 | 请求新审批卡，核对摘要并点击**允许**。 |
| 审批摘要已过期 | 输入发生变化。变更 1 个 DEM 像元也会使审批失效。 | 刷新运行并审批更新后的摘要。未变化的步骤复用缓存成果。 |
| 地图或属性表选区过期 | 草稿引用了超时选区。 | 移除旧附件，重新选取要素并附加。[选区恢复](visualization-studio.zh.md#recover-from-common-errors) |
| 环境就绪状态过期或未知 | 缺少当前环境检查。 | 在**设置 → 环境诊断**中重新检查，或运行 `gis-doctor`，按报告提示处理。 |
| `EXTENSION_REVOKED` 或存储根目录缺失 | 快照已在锁内撤销，或扩展存储无法解析（`unknown`）。 | 确认撤销或恢复可信存储根目录。快照已撤销时审批替代版本。[扩展恢复](creation-mode.zh.md#recover-from-common-errors) |
| 签名前整合包运行时不一致 | 归档中的运行时文件与 `runtime/packages` 下的 `lib/` 暂存副本不一致。 | 重新构建受影响的运行时和整合包归档，然后暂存到新目录。[发布者签名](#sign-a-release) |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` 或 POSIX 私有文件错误 | 宿主无法确认开发存储、签名密钥、快照或撤销记录的访问权限为私有。 | Windows 使用属主和 ACL 已核验的私有 NTFS 存储。POSIX 宿主须移除符号链接，核对预期属主 UID、`0700` 密钥目录与 `0600` 私钥权限。 |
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

- **宿主联网与离线计算。** 五个 GIS 预设均在宿主上执行搜索、抓取和经批准的下载。计算沙箱保持离线，`L1_BWRAP` 使用 `--unshare-all`，`L1_OCI` 使用 `--network=none`。各预设均禁用 `tool-bash`、`tool-pwsh` 和 `ptc-runtime`。标准 `web-app` 沿用原有 Web 配置。
- **模型可见技能。** 启动器按整合包限定的配置档中，模型可见技能的并集为 13 项。全部配置档的并集为 26 项，单一配置档最多 10 项。`skill-gis-environment-diagnosis` 仅供操作员使用。
- **内存档位。** 常规档位为 1、2 和 4 GiB。须显式选择 6 GiB 档，并在 OCI 中使用 `sci` 镜像。该档位占用独占租约，另需 1 GiB 可用宿主内存。
- **开发整合包互斥。** `gis-pack-geoai-dev.dspack` 与 `gis-pack-workbench-all.dspack` 互斥，开发授权也不解除此限制。[开发存储与授权](creation-mode.zh.md#isolated-dev-keys)
- **遥感与云连接器。** 暂缓开放的遥感领域不在已审核的工具集内。两个云连接器与本地整合包分列。Google Earth Engine 已禁用。OGC 需单独授权并配置服务，请通过回环 HTTPS 调用同步 Processes。

继续参阅[数据展示与制图](visualization-studio.zh.md)、[创造模式](creation-mode.zh.md)、[工作流与交付](workflows.zh.md)、[GeoAI](geoai.zh.md)或[专业领域计算速查](domain-recipes.zh.md)。
