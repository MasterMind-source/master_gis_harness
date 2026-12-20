# Master GIS Harness

**开源 AI 智能体地理空间工程工作台：多引擎空间编排、跨平台沙箱隔离、离线交互复核与可追溯交付。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![120 GIS plugins](https://img.shields.io/badge/GIS_plugins-120-21618c)](#plugin-architecture) [![118 local plugins](https://img.shields.io/badge/local_plugins-118-21618c)](#packs) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

[English](README.md) | 中文

[产品概述](#overview) · [系统架构](#architecture) · [均衡业务包](#packs) · [快速开始](#run) · [使用示例](#live-showcase) · [运行边界](#validation) · [仓库目录](#repository-layout) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本软件可执行空间工具与本地命令。请始终在可丢弃的数据副本上操作，启动前检查沙箱隔离与费用策略，并严禁将 API 凭据提交到 Git 或挂载进计算容器。托管模型会接收任务提示词并产生提供方费用。

<a id="overview"></a>

## 1 · 产品概览

Master GIS Harness 是基于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 和 [Cordis](https://github.com/cordiverse/cordis) 的 GIS 工程工作台。通过桌面启动器或 Web 界面管理工作区，编排空间分析，检查成果并交付。

- **空间分析。** 通过类型化工具调用 GDAL/OGR、PROJ、PyQGIS、GRASS GIS、SAGA GIS、PDAL 和本地 PostGIS 等引擎，处理矢量、栅格、遥感、水文、点云、测绘和摄影测量数据。
- **工作流与制图。** 在节点画布编排可审批的 GIS 工作流，在 QGIS Studio 预览项目并把要素选回对话，制作专题图、布局、标签和多页图集。
- **GeoAI。** 根据沙箱中实际可运行的硬件规划实验，使用 CPU 准备空间样本、运行表格模型，或用经审查的 GPU 驱动训练视觉模型并离线检查产物。

<a id="architecture"></a>

## 2 · 架构与核心能力

启动器验证业务包、隔离实例，并将模型凭据保留在宿主侧。工作台向 agent 提供获准的工作区上下文，按需激活工具。计算工具使用一次性 `L1_BWRAP` 或 `L1_OCI` 沙箱，读取不可变输入快照，回读检查后原子发布成果。工作台用 `gis.receipt.v2` 展示来源和 `verifiedFacts`，并支持类型化的多成果 ZIP 交付。

<a id="plugin-architecture"></a>

### 插件目录

[插件目录](packages/gis/plugin-catalog/README.zh.md)收录 **120 个规范 GIS 插件、155 个工具**。其中 **118 个插件可在本地部署**，另有两个延后开放的云连接器 `gis-ext-earth-engine` 和 `gis-ext-ogc-processes`。具体工具由所选配置、引擎可用性和 Session 授权决定。

<a id="packs"></a>

### 离线业务包

发行包含 **20 个均衡离线 `.dspack` 包**及 **5 个传统包**。每个本地插件在均衡系列中恰好由一个基础、领域或扩展包拥有。场景包和全工作台包复用这些所有者的内容。启动器通过受信公钥验证 Ed25519 签名，并核对 SHA-256 摘要。

### 产品指南

- [业务包、安全执行与成果交付](docs/gis/operations.zh.md)
- [节点工作流与审批](docs/gis/workflows.zh.md)
- [QGIS Studio 与专业制图](docs/gis/qgis-studio.zh.md)
- [GeoAI 硬件规划、训练与离线评估](docs/gis/geoai.zh.md)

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

内置源码配置包括：`gis-core`（矢量与制图）、`gis-terrain-hydro`（地形、水文与淹没）、`gis-remote-sensing`（光谱与变化检测）、`gis-3d-survey`（三维网格与测绘）及 `gis-dev-authoring`（依托 `gis_author_trial` 在隔离沙箱内自建插件、技能与清单）。打开 `dsh` 输出的本地地址，选择工作区并在**设置 → 模型**配置提供方后即可开始对话。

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

工具回读验证成果字节、结构和已声明的检查项。请核对 CRS、单位、垂直基准和输入覆盖范围，再将成果用于实际决策。制图合规检查提供规则匹配结果，法律状态始终为 `UNKNOWN`。GeoAI 静态离线检查验证模型格式、数值和可用的推理路径。预测质量需要有标注的独立地理留出数据。

<a id="repository-layout"></a>

## 6 · 仓库目录、开发与许可证

### 仓库目录

| 路径 | 用途 |
|---|---|
| `apps/gis-launcher-desktop/` | 轻量 Tauri v2 桌面启动器壳 |
| `packages/gis/launcher-core/` | 无头启动器核心、多实例管理、签名包组合与宿主独占 WAL 代理 |
| `packages/gis/sandbox-runner/` | 统一跨平台沙箱隔离（`L1_BWRAP` / `L1_OCI`）与原子发布层 |
| `packages/gis/geoai-lab/` | 自由 GeoAI 实验室、`gis_geoai_kit` 空间原语与受审 GPU/ONNX 评测集成 |
| `packages/gis/` | 全部规范 GIS 业务插件、专业引擎适配器、只读预览工作台与目录 |
| `packages/bundle/gis-*/` | 编译后的源码配置与 Cordis 补丁 |
| `skills/`、`packages/skill/skill-gis-bundled/` | 内置 GIS `SKILL.md` 作业指南与加载器 |
| `packages/mcp/` | 受策略控制的 QGIS Desktop MCP 连接器 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 智能体运行时、Web/CLI 宿主与前端工作台 |
| `deploy/`、`docker/` | Conda、Pixi 与 OCI CPU/SAGA/GPU 运行时定义 |
| `scripts/gis-*/` | 宿主体检（`gis-doctor`）、业务包构建验签、表驱动 E2E 与工作流回归 |
| `docs/showcase.zh.md`、`docs/assets/showcase/` | 全 11 大业务领域完整实测图集与精选展示截图 |

### 集成工作台

通过[架构指南](docs/architecture.zh.md)和 [GIS 服务参考](docs/subsystems/gis.zh.md)了解如何将工作台集成到 Cordis 配置。源码环境参见[开发指南](docs/development.zh.md)。

### 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 构建，并集成开源地理空间软件社区的各项专业引擎。

<a id="license"></a>

### 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
