# Master GIS Harness

**开源 AI 智能体地理空间工程工作台：多引擎空间编排、可扩展沙箱隔离、可视化批量工作流与可追溯交付。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![120 GIS plugins](https://img.shields.io/badge/GIS_plugins-120-21618c)](#plugin-architecture) [![158 GIS tools](https://img.shields.io/badge/GIS_tools-158-21618c)](#plugin-architecture) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

[English](README.md) | 中文

[核心能力](#overview) · [架构与离线包](#architecture) · [快速开始](#run) · [实战展示](#live-showcase) · [运行边界](#validation) · [仓库目录](#repository-layout) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本软件可执行空间工具与本地命令。请始终在可丢弃的数据副本上操作，启动前检查沙箱隔离与费用策略，并严禁将 API 凭据提交到 Git 或挂载进计算容器。托管模型会接收任务提示词并产生提供方费用。

<a id="overview"></a>

## 1 · 核心能力

Master GIS Harness 是基于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 和 [Cordis](https://github.com/cordiverse/cordis) 构建的开源地理空间工程工作台，主要围绕以下五个方面展开：

### 1.1 · 适配空间数据处理的 Agent 闭环与任务规划

- **空间上下文与按需工具发现。** 自动管理工程会话与获准工作区元数据，在收录 **158 个空间工具**的静态目录内按配置与授权按需发现和激活工具；支持在二维地图及嵌入式 WebGL2 静态 GLB 三维视图中直接点选要素并手动附加到对话草稿。
- **空间感知校核与可验证沙箱执行。** 适用工具与工作流在执行前自动预检坐标系（CRS）、单位及宿主机硬件/内存预算；计算路径在断网的一次性沙箱（`L1_BWRAP` 或 `L1_OCI`）内运行，原子发布前执行独立回读质检，并生成 `gis.receipt.v2` 回执，注明产出插件并包含确定性的 `verifiedFacts`。
- **自扩展“创造模式”。** 遇到未内置的新格式或新算子时，在开发授权下可由 AI 协助生成候选编解码器或算子，经静态审计、离线样例试跑及人工批准后由宿主执行 Ed25519 签名，启用快照在下一次解析即刻生效、无需重启。

### 1.2 · 丰富的空间数据格式、基础算子与出图能力

- **多源数据格式与窗口流式计算。** 除 GeoTIFF、Shapefile、GeoPackage、ENVI、LAS/LAZ 等常规格式外，本地科学计算容器内置 **NetCDF、HDF5、Zarr**（支持变量、时间、层级切片与整数 QA 掩膜解码）、**COG**（支持波段、概览、QA 与窗口读取）及 **GeoParquet**（支持几何列、属性列、空间范围与 CRS）五种解码能力；共享窗口流式 I/O 使适用栅格工具能在常规工作站内存上限内稳定运行。
- **全领域空间与科研算子。** 已封装 **118 个本地可部署插件**，覆盖矢量与栅格分析、拓扑投影、地形水文、多源遥感（光谱、变化检测、SAR、高光谱、LiDAR）、大地测绘平差、摄影测量、点云三维与路网轨迹；随仓科研扩展示例在经试跑、签名并启用后，支持 Theil–Sen 趋势、Mann–Kendall 检验、单断点分段回归、时空配对验证（`R`/`Bias`/`RMSE`/`ubRMSE`）、面积守恒重采样、普通克里金与空间表格归因。
- **专业制图与出版级统计图表。** 支持专题分级、避碰及沿线弯曲标注、规则合规预检（法律状态始终为 `legalStatus: UNKNOWN`）与按页导出的多页 GeoPDF 图册（取决于 GDAL 能力），同时支持散点密度、时间序列、箱线图、误差分布、特征重要性与 PDP 等出版级统计图表（输出 PNG、SVG、PDF）。

### 1.3 · 长流程节点编排、多维批处理与可复现交付

- **可视化节点工作流画布。** 提供类似 ComfyUI 的有向无环图（DAG）画布，覆盖 **110 项经审计的工作流约定**，可将空间分析、专业制图、QGIS 处理与已签名自定义算子串成端到端长流程；输入变更自动失效下游节点，重跑时复用已验证中间结果，并支持符合条件的单节点调度与回执查看。
- **表驱动多维批处理。** 支持导入 CSV 或类型化清单表，按复合键（如产品 × 年份 × 区域/站点）批量配对运行，提供检查点续跑与 JSON/CSV 汇总表；仅显式允许的发布前业务错误可跳过，遇到系统故障或发布状态不明时自动停止调度待复核。
- **工程与科研双出口交付。** 宿主可将已完成的工作流一键导出为**工程交付 ZIP**（数据、地图/图册、图表、质检报告及将文件关联到源路径和步骤回执摘要的清单），或轻量化的 **RO-Crate 1.1 科研复现 ZIP**（锁定工作流图、脱敏参数、回执、小型产物、数据 SHA-256 摘要以及记录的镜像与扩展快照标识）。

### 1.4 · 硬件自适应空间模型训练与离线评测（GeoAI）

- **空间视觉与表格建模。** `gis_geoai_kit` 支持带缓冲区的空间划分、影像切片、旋转仿射回投和同源栅格拼接。四个受审 CUDA 驱动覆盖目标检测、语义分割、双时相变化检测和像元回归（`pytorch_pixel_regression`）。空间表格模型还支持通过扩展进行特征归因。
- **硬件自适应规划与显存治理。** 自动探测宿主机 CPU、内存与 GPU 能力（支持 CPU 与合格 NVIDIA CUDA 执行，支持 ROCm 与 MPS 探测）并自适应生成训练方案；通过设备 UUID 独占租约、显存余量控制与退出后强制复核降低 OOM 风险，清理未确认时隔离设备。
- **零 pickle 地理留出评分。** 选定模型后，`scoreHoldout` 在离线 CPU 容器中用独立标注的测试块评估表格 JSON 模型和自包含的栅格 ONNX 计算图。切片重叠时，每个有效源像元只计一次。静态检查还支持具名且数值有限的 `safetensors` 权重。

### 1.5 · 嵌入式 QGIS 工作室与主流开源地学生态

- **嵌入式 PyQGIS 实时工作室。** Mode B 在右栏为可信本地工程提供基于 PyQGIS 的实时交互画布（使用隔离的私有配置，不启用操作系统级沙箱），支持矢量/栅格调样式、安全过滤表达式、属性表与地图双向点选联动、打印布局微调、多工程切换及崩溃草稿恢复；Mode A 预留可选原生桌面交接，需宿主机具备 QGIS、Xvfb、支持 HTML5 的 Xpra 及查看器前置条件。
- **QGIS 算子扩族与热插拔。** 内置 **45 个 QGIS Processing 配方**（含多输出水文分析），支持按批准资产 ID 热插拔 `.qml` 样式与 `.qpt` 布局模板，并支持将经签名与静态审计的自定义 Python 脚本及 `.model3` 模型放入断网 `L1_OCI` 沙箱运行并做独立回读。
- **主流开源引擎集成与签名离线分发。** 在统一沙箱架构下集成 **GDAL/OGR、GRASS GIS、SAGA GIS、WhiteboxTools、PDAL、Orfeo ToolBox（OTB）、COLMAP、OpenDroneMap、RTKLIB 与 PostGIS**，全套能力编排为 **20 个带签名的均衡离线 `.dspack` 包**，由受信 Ed25519 公钥与逐包 SHA-256 摘要核验后支持纯本地离线部署。

<a id="architecture"></a>

## 2 · 架构、目录与离线业务包

启动器核验业务包签名、隔离本地实例，并将模型凭据严格保留在宿主侧。工作台按授权注入工作区上下文，按需激活工具与内置技能。计算工具在一次性断网沙箱中读取冻结输入快照，回读核验后由宿主原子发布成果。

<a id="plugin-architecture"></a>

### 插件目录

[插件目录](packages/gis/plugin-catalog/README.zh.md)收录 **120 个规范 GIS 插件、158 个工具、110 项工作流约定与 27 个内置技能**（每个配置最多向模型开放 10 个技能）。目录分为 **30 个核心条目**、**88 个按需库条目**以及两个延后开放的云连接器 `gis-ext-earth-engine` 和 `gis-ext-ogc-processes`。默认 `gis-core` 配置启动时挂载零个库插件。[`lib/index.json`](lib/index.json) 是按需条目和随附库资产的唯一官方索引。

<a id="packs"></a>

### 离线业务包

发行定义 **20 个均衡离线 `.dspack` 包**及 **5 个传统包**。每个本地插件在均衡基础、领域与扩展包中恰好由单一包独占拥有（包含独立的 `gis-pack-qgis` 与 `gis-pack-cartography-pro` 整合包），场景包与全工作台包无重复地组合这些所有者的能力。

### 产品指南

- [GIS 快速入门、开箱配置与创造模式](docs/gis/operations.zh.md)
- [城市矢量分析、空间统计与跨运行对比](docs/gis/vector-analytics.zh.md)
- [地形水文、专题制图与 QGIS Studio](docs/gis/qgis-studio.zh.md)
- [科学数据、批处理汇总与科研复现](docs/gis/workflows.zh.md)
- [多源遥感与 GeoAI 建模评测](docs/gis/geoai.zh.md)
- [三维点云与大地测量](docs/gis/3d-survey.zh.md)

<a id="run"></a>

## 3 · 快速开始

### 3.1 · 跨平台桌面与命令行启动器（GIS Launcher）

[Tauri v2 桌面启动器](apps/gis-launcher-desktop/README.zh.md)与[命令行核心](packages/gis/launcher-core/README.zh.md)共用同一本地宿主内核：

- **Linux（x86_64）**：同时支持原生 `bwrap`（`L1_BWRAP`）与 Docker/Podman OCI（`L1_OCI`）双运行模式。
- **Windows 10/11（x64）**使用 Edge WebView2、Windows 凭据管理器/DPAPI 与 Docker/Podman Linux OCI 容器。桌面与凭据存储已在 Windows 10 验证。OCI 工作流能否运行取决于容器运行时和部署配置。
- **macOS（arm64/x64）**的桌面与钥匙串功能需在目标硬件上验证。

1. 配置私有启动器根目录、`policy.json`、已构建的可信仓库、已签名均衡包目录、独立 Ed25519 公钥与系统凭据库（详见[启动器宿主策略](packages/gis/launcher-core/README.zh.md#host-policy)）。
2. 新建实例、选择运行模式（`native` 或 `oci`）与业务包组合，执行 `gis-doctor` 体检并验签。
3. 使用数据副本启动工作台。各实例工作区与 `DSH_HOME` 彼此隔离，用量统一记录在宿主 WAL 账本中。

<a id="run-from-source"></a>

### 3.2 · 从源码启动（Linux x86_64）

原生或 OCI 运行环境部署详见 [deploy/README.zh.md](deploy/README.zh.md) 与[环境规格](scripts/gis-doctor/env-spec.json)。核心源码依赖如下：

| 范围 | 依赖 | 用途 |
|---|---|---|
| 构建与宿主 | Node.js ≥ 24.9.0、`pnpm@11.28.5` | 工作区构建、CLI 与 Web 宿主 |
| 沙箱隔离 | Bubblewrap（`bwrap`）、用户命名空间、`prlimit`、`libseccomp`（或 Docker/Podman） | 无网任务执行与进程树回收 |
| 空间核心 | Python 3.13+、GDAL/OGR Python 绑定、PROJ（含 `proj.db`）、NumPy、Pillow | 栅格/矢量读写、坐标变换与出图 |
| 专业引擎 | QGIS/PyQGIS、GRASS GIS、PySheds、PDAL、GNU Gama、SciPy、Matplotlib、中文字体 | 制图、水文、点云、控制网平差与空间统计 |

```sh
# 1. Install and build workspace
pnpm install --frozen-lockfile
pnpm run build --serial

# 2. Check local environment readiness
node scripts/gis-doctor/cli.mjs --profile all --human

# 3. Launch a source profile on a dedicated workspace copy
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

常规 GIS 作业使用 `gis-core`，DEM、排水和淹没分析使用 `gis-terrain-hydro`，光谱和变化分析使用 `gis-remote-sensing`，三维网格和测绘使用 `gis-3d-survey`。GeoAI 和扩展编写需要独立开发授权。打开 `dsh` 输出的本地地址，选择工作区，并在**设置 → 模型**配置提供方。参见 [GIS 操作指南](docs/gis/operations.zh.md#activate-domain-tools)。

**提示词示例：**
- *矢量分析（`gis-core`）*：“检查 `entrances.gpkg` 的坐标系与单位。如果是米制投影坐标系，为每个入口生成 50 米缓冲区，与 `flood.gpkg` 求交计数，并打包混合交付 ZIP。”
- *地形水文（`gis-terrain-hydro`）*：“检查 `dem.tif`，计算度制坡度，并对比 90 米与 95 米静水位的连通淹没面积变化。”
- *插件开发（`gis-dev-authoring`）*：“生成一个统计 WGS84 点数并返回包围框的 TypeScript 插件，在隔离环境试跑样例并列出待审文件。”

<a id="live-showcase"></a>

## 4 · 代表性实战展示

以下精选五组来自真实 `deepseek-flash` 本地会话的代表画面。查看全部 **11 大业务领域**的完整实测图集（22 张高清实景图，涵盖空间统计与 IDW、遥感懒激活、GNU Gama 大地平差、GRASS 桌面引擎、NAIP 正射镶嵌质检、GeoAI RTX 4060 监控与回投及 Windows 10 OCI 实机，附完整提示词与工具调用链），请进入 **[全 11 大业务领域完整实测展示](docs/showcase.zh.md)**。

### 下曼哈顿矢量空间关联

230 个 MTA 地铁入口中，19 个原始点位落入初步划定的洪泛面（采用 NYC DOT / NYC Open Data 与 FEMA 初步洪泛图，仅作初筛演示）。

![洪泛面上的入口点位与联动属性表](docs/assets/showcase/01-vector-join.png)

### 点选高程带回传增量改图

在罗利样区工作台点选 90–100 米高程带并回传对话，智能体将对应 12,195 个像元突出为玫红色，同时保留初版成图不变。

![改色后的罗利分层设色图](docs/assets/showcase/02-map-selection.png)

### 双水位静水淹没卷帘对比

在 USGS 3DEP 高程栅格上，水位由 90 米升至 95 米使连通积水增加 62.18 公顷（两档湿区触及边界且垂直基准未核实，仅作初筛对比）。

![两幅水深栅格之间的卷帘分隔线与直方图](docs/assets/showcase/03-flood-swipe.png)

### 离线沙箱 WebGL2 三维地形拾取

在 `connect-src 'none'` 的离线 WebGL2 沙箱视图中旋转 USGS 3DEP 地形网格（50,176 顶点、99,458 三角面）并拾取地表三维坐标。

![地形网格与 WebGL2 拾取信息](docs/assets/showcase/05-terrain-webgl2.png)

### 跨平台桌面启动器与 Windows 10 OCI 工作台

在 Tauri v2 桌面启动器中完成宿主体检、签名均衡业务包拼装与共享用量查看，随后一键拉起隔离的原生或 OCI 实例。

![桌面启动器中的宿主体检、用量与业务包选择](docs/assets/showcase/08-launcher.png)

> **浏览全 11 大业务领域（[完整实测图集](docs/showcase.zh.md)）：** [01 矢量与空间库](docs/showcase.zh.md#domain-01) · [02 专题制图与点选改图](docs/showcase.zh.md#domain-02) · [03 栅格与静水淹没](docs/showcase.zh.md#domain-03) · [04 空间统计与 IDW](docs/showcase.zh.md#domain-04) · [05 遥感懒激活](docs/showcase.zh.md#domain-05) · [06 三维 WebGL2](docs/showcase.zh.md#domain-06) · [07 大地测量与 GNU Gama](docs/showcase.zh.md#domain-07) · [08 开源桌面引擎](docs/showcase.zh.md#domain-08) · [09 摄影测量正射质检](docs/showcase.zh.md#domain-09) · [10 GeoAI 与 RTX 4060](docs/showcase.zh.md#domain-10) · [11 Linux 与 Windows 10 启动器/OCI](docs/showcase.zh.md#domain-11)

<a id="validation"></a>

## 5 · 运行与成果边界

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

工具回读验证成果字节、结构和已声明的检查项。请核对 CRS、单位、垂直基准和输入覆盖范围，再将成果用于实际决策。制图合规检查提供规则匹配结果，法律状态始终为 `UNKNOWN`。GeoAI 静态离线检查验证模型格式、数值和可用的推理路径；真实预测质量需要有标注的独立地理留出数据。QGIS Studio Mode B 在可信本地工程上使用隔离私有配置运行，不启用操作系统级沙箱；Mode A 原生桌面串流需要可选宿主机显示依赖（QGIS、Xvfb 及支持 HTML5 的 Xpra）。

<a id="repository-layout"></a>

## 6 · 仓库目录、开发与许可证

### 仓库目录

| 路径 | 用途 |
|---|---|
| `apps/gis-launcher-desktop/` | 轻量 Tauri v2 桌面启动器壳 |
| `packages/gis/launcher-core/` | 无头启动器核心、多实例管理、签名包组合与宿主独占 WAL 代理 |
| `packages/gis/sandbox-runner/` | 统一跨平台沙箱隔离（`L1_BWRAP` / `L1_OCI`）、硬件租约与原子发布层 |
| `packages/gis/asset-registry/` | 只读热插拔资产、数据集规范与引擎配方快照注册表 |
| `packages/gis/qgis-studio/` | 嵌入式 PyQGIS Mode B 工作室、工程锁交接、布局桥接与可选 Mode A 适配器 |
| `packages/gis/geoai-lab/` | GeoAI 硬件规划、`gis_geoai_kit` 空间原语、受审视觉/表格驱动与零 pickle 评测 |
| `packages/gis/` | 全部规范 GIS 业务插件、专业引擎适配器、只读预览工作台与目录 |
| `packages/bundle/gis-*/` | 编译后的源码配置与 Cordis 补丁 |
| `skills/`、`packages/skill/skill-gis-bundled/` | 内置 GIS `SKILL.md` 作业指南与加载器 |
| `packages/mcp/` | 受策略控制的 QGIS Desktop MCP 连接器 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 智能体运行时、Web/CLI 宿主与前端工作台 |
| `deploy/`、`docker/` | Conda、Pixi 与 OCI CPU/SAGA/GPU/科研运行时定义 |
| `scripts/gis-*/` | 宿主体检（`gis-doctor`）、业务包构建验签、表驱动 E2E 与工作流回归 |
| `docs/showcase.zh.md`、`docs/assets/showcase/` | 全 11 大业务领域完整实测图集与精选展示截图 |

### 集成工作台

通过[架构指南](docs/architecture.zh.md)和 [GIS 服务参考](docs/subsystems/gis.zh.md)了解如何将工作台集成到 Cordis 配置。源码环境参见[开发指南](docs/development.zh.md)。

### 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 构建，并集成开源地理空间软件社区的各项专业引擎。

<a id="license"></a>

### 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
