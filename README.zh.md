# Master GIS Harness

[English](README.md) | 中文

[核心架构](#architecture) · [快速开始](#run) · [Profile 与整合包](#profiles-and-distribution) · [验证状态与边界](#verification-status-and-boundaries) · [仓库目录总览](#repository-layout) · [许可证](#license)

**Master GIS Harness** 是基于 [DeepSeek Harness（`dsh`）](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 插件内核构建的开源 GIS / 遥感 / 测绘 AI Agent 工作台。项目采用「原子即插即用」与「分业务 `.dspack` v3 整合包」双层分发模式（参考并致敬 HDSL / PackForge 生态思路），在不侵入上游 `apps/web` 主壳的前提下，将专业空间工具、轻量 Skill、离线前后端预览与外部 GIS 引擎有机组合为可验证的工作台。

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="architecture"></a>

## 核心架构

Master GIS Harness 在统一的 Cordis 运行时之上，编排 108 项规范 GIS 插件、22 项符合 `agentskills` 标准的轻量 Skill、5 套编译生成的业务 Profile、隔离离线二维/三维预览及受策略门控的 MCP 连接器：

```mermaid
flowchart TB
  User["User / Agent Session"] --> Host["DSH Host & Cordis Kernel"]
  Host --> Control["Discovery, Context Bridge & Planning"]
  Host --> Skills["22 Lightweight Skills (skills/* + skill-gis-bundled)"]
  Host --> Profiles["5 Compiled Profiles (gis-bundle-manifest)"]
  Host --> MCP["MCP Pre-Registration Policy & C03 Route Mutex"]
  Profiles --> Plugins["108 Canonical GIS Plugins (packages/gis/*)"]
  Plugins --> Workers["Bubblewrap / Isolated Local Workers"]
  Workers --> Engines["GDAL/OGR, QGIS, GRASS, PDAL, GNU Gama, PySheds"]
  MCP --> QGISDesktop["mcp-qgis-desktop (QGIS 3.44 Desktop)"]
  Host --> UI["Zero-Invasion Web UI Extensions (Canvas 2D + Sandboxed 3D GLB)"]
```

### 核心能力亮点

- **108 项规范 GIS 插件全覆盖**：涵盖矢量/拓扑/坐标系、地形与水文、遥感与光谱分析、三维/点云/摄影测量、大地与工程测量平差、时空轨迹分析、外部引擎桥接（GDAL/OGR、QGIS、GRASS、PDAL、GNU Gama、PySheds）及工作台调度基础设施（`packages/gis/*`）。
- **轻量开放 Skill 体系**：提供 22 项符合开放 `agentskills` 目录标准的静态轻量 Skill（`skills/<name>/SKILL.md`），通过单一极薄 DSH 注册壳（`packages/skill/skill-gis-bundled/`）按 Profile 严格白名单挂载（每套 Profile 模型可见 Skill `≤ 10` 项），并配备 User-only 显式环境诊断 Skill（`skill-gis-environment-diagnosis`）。
- **固定装配 Profile 与 `.dspack` v3 业务整合包**：由 `gis-bundle-manifest` 单一声明源编译生成 5 套 Profile（`gis-core`、`gis-terrain-hydro`、`gis-remote-sensing`、`gis-3d-survey`、`gis-dev-authoring`），并支持产出 5 套 `.dspack` v3 业务整合包（4 套垂域包与 `gis-pack-workbench-all` 全能工作台包）。
- **离线专业前端工作台（零侵入 `apps/web`）**：升级版有界版本化 `data-preview` RPC 配合 Canvas 2D 投影坐标视图（已实测 UTM `EPSG:26918`）、精确 FID 双向定位、未知 CRS 显式拒绝叠加、多图层重投影与卷帘/并排对比、栅格波段拉伸/32-bin 直方图/NoData 掩膜、绑定 SHA-256 收据的科学状态徽章、原生 `ui-jobs` 作业流，以及隔离沙箱 `3d-web` 静态 GLB 三维预览（`<iframe sandbox="allow-scripts">` + `connect-src 'none'`）。
- **MCP 安全策略与多源调度**：提供 `gis_discover_capabilities` 统一只读能力发现、`agent/pre-step` 动态上下文桥接、Session 级（路径 A）与 Profile 级（路径 B）双路径准入、`mcp-client` 注册前 Schema/Allowlist/漂移即时撤销策略，以及原生 `gis-ext-qgis-processing` 与 `mcp-qgis-desktop` 之间的 C03 任务级互斥路由。
- **环境自检与分层运行时**：提供只读宿主机体检工具 [GIS 环境诊断](scripts/gis-doctor/README.zh.md) 以及 `deploy/` 下的分层 Conda / Pixi / OCI Dockerfile 规格（`deploy/README.md`，覆盖 CPU 层与 RTX 4060 8 GB CUDA 显存护栏规格）。

<a id="run"></a>

## 快速开始

### 环境前提

- **主要实测平台**：Linux（`x86_64`），需安装 `Node.js >= 24.9.0`、`pnpm@11.28.5`、`Bubblewrap`（`bwrap`）与 `jq`。
- **系统 GIS 引擎**（参考 Linux 部署）：含 GDAL/OGR 与 PROJ（`proj.db`）的 Python 3、NumPy、SciPy、Matplotlib、Pillow、QGIS（`qgis_process`）、GRASS GIS、PDAL、GNU Gama，以及用于流域水文的 PySheds 0.5。

<a id="run-from-source"></a>

### 从源码安装、构建与启动

```sh
pnpm install --frozen-lockfile
pnpm run build
```

启动 GIS Profile 前可先执行只读环境体检：

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

使用内置 GIS Profile 启动 Web 工作台（本机默认监听 `http://127.0.0.1:3080`；无头或 SSH 环境可追加 `--no-open`）：

```sh
pnpm dsh --profile gis-core web
```

内置可用 GIS Profile：`gis-core`、`gis-terrain-hydro`、`gis-remote-sensing`、`gis-3d-survey` 与 `gis-dev-authoring`。工作区配置与模型 Provider 设置详见 [Web UI 指南](docs/user/guide/index.zh.md)。

### 独立回归与验收入口

- **真实业务回归（纽约洪泛筛查 + Raleigh 地形水文与制图）**：详见 [GIS 业务回归指南](scripts/gis-regression/README.zh.md)（`scripts/gis-regression/run-all.sh`）。
- **M6 离线 GPU 边界、108 插件跨平台矩阵与 R05 科学精度基准**：

```sh
node scripts/gis-m6/verify-gpu-backends.mjs
node scripts/gis-m6/audit-platform-matrix.mjs
node scripts/gis-m6/run-r05-benchmarks.mjs
```

<a id="profiles-and-distribution"></a>

## Profile 与双层分发

| Profile | 业务定位 | 编译产物包 | 模型可见 Skill 数 |
|---|---|---|---:|
| `gis-core` | 矢量分析、坐标系、拓扑、预览与制图交付 | `packages/bundle/gis-core` | 8 |
| `gis-terrain-hydro` | 地形衍生指标、流域提取与 D05 水文链 | `packages/bundle/gis-terrain-hydro` | 8 |
| `gis-remote-sensing` | 多光谱、原生 NDVI、遥感分类与变化检测 | `packages/bundle/gis-remote-sensing` | 10 |
| `gis-3d-survey` | 点云处理（PDAL）、三维 GLB 与测量平差 | `packages/bundle/gis-3d-survey` | 7 |
| `gis-dev-authoring` | 插件、Skill、MCP 与 `.dspack` 开发打包 | `packages/bundle/gis-dev-authoring` | 6 |

- **三矩阵独立兼容分账**：分别独立验证（1）Stock 上游 DSH 原子即插即用白名单（3 项纯宿主包）；（2）Pinned GIS Fork 5 套 `.dspack` v3 整合包（在 `bwrap --unshare-net` 断网、空缓存与空 `DSH_HOME` 下完成全量复装）；（3）`.dspack` v3 / `manifest v5` 协议本地往返与路径搬迁（外置 HDSL / PackForge CLI 为可选集成）。
- **分层运行时部署**：`deploy/` 提供分层 Conda、Pixi 与 OCI Dockerfile 声明（`gis-runtime-core`、`gis-runtime-rs`、`gis-runtime-3d-cpu` 及带门禁约束的 `gis-runtime-3d-gpu`）。

<a id="verification-status-and-boundaries"></a>

## 验证状态与边界声明

Master GIS Harness 严格遵循诚实分账原则，将工程构建、离线契约、真实宿主业务实验与科学精度基准独立计分，绝不混同。

| 验证维度 | 当前状态 | 实测范围与明确边界 |
|---|---|---|
| **离线冻结安装与构建** | 已实测（`PASS`） | Linux 环境下 `pnpm install --frozen-lockfile --offline` 与 10/10 构建门禁全绿。 |
| **108 规范插件与 E1–E5 业务实验** | 已实测（`PASS`） | 覆盖纽约洪泛筛查、Raleigh 20/20 水文与制图交付、Sentinel-2 原生 NDVI、三维 CPU→GLB、真实 QGIS 3.44.12 E5 与 C03 互斥及 Playwright 二维/三维浏览器 E2E。 |
| **22 项轻量 Skill 与 5 套 `.dspack` v3** | 已实测（`PASS`） | L1 静态检查 22/22、L2 真实 DSH 离线加载、User-only 拒绝边界及 `bwrap --unshare-net` 断网空缓存复装全部通过；真实大模型 L3 成对盲评依赖外部模型服务。 |
| **D01–D07 跨插件数据契约** | 诚实分账通过 | 51/51 独立契约通过；本机运行时 D01/D04/D05/D06 为 `PASS`，D03 为 `PASS_WITH_CALLER_JOIN`，D02/D07 为 `PARTIAL`（缺离线 PyCOLMAP/NumPy 2.4.6/PySAL wheel，外部缺失二进制均安全拒绝）。 |
| **R05 科学精度基准（5 领域）** | 部分范围实测（`PARTIAL_SCOPE_PASS`） | 独立于工程 PASS；已实测遥感配准、Sentinel-2 L2A 反射率解码与 NDVI（大气反演未验收）、D8 水文汇流（Raleigh 固定裁片与解析斜面）、RINEX 3.04/2.11 头文件与时间（`ext-rtklib` 缺失）及 PDAL 2.9.3 SMRF 合成标注 LAS 地面滤波。 |
| **云端连接器（`earth-engine`、`ogc-processes`）** | 暂缓（`DEFERRED_BY_USER`） | 离线契约与本地打包已验；真实云端账号与远端服务在线联调当前暂缓。 |
| **GPU 外部重型后端（COLMAP、ODM、遥感 GeoAI）** | 护栏与拒绝边界已验（`BACKEND_ARTIFACT_ABSENT`） | 已完成 RTX 4060（8 GB CUDA）硬件探测、8 GB 显存护栏规格（`deploy/`）、9/9 拒绝清理检查（0 泄漏）与 4/4 遥感 CPU 路径实测；完整 GPU 运行时放行需自行准备准入的离线 CUDA wheelhouse / OCI rootfs 并完成本机 OOM 与数值对照实测。 |
| **跨平台支持矩阵（108 项插件）** | Linux 实测 / 非 Linux `STATIC_AUDIT_ONLY` | 基于 108 项规范插件源码静态审计：Linux **106 原生 / 2 仅远端 / 0 拒绝**；macOS 与 Windows 各 **12 原生 / 96 仅 Linux 容器或远端 / 0 拒绝**（静态审计口径，未在真 macOS/Windows 宿主机运行）。 |
| **HDSL / PackForge 外置 CLI** | 可选集成（`PENDING_HOST_TOOL`） | `.dspack` v3 / `manifest v5` 协议本地闭环与搬迁已验；完整 GIS Fork 工作台当前通过 `pnpm dsh --profile <name>` 或容器启动。 |
| **科学声明与工程边界** | 受控收据绑定 | 所有自动产出默认绑定文件哈希收据与科学状态徽章（缺证显式标为 `UNKNOWN`）；高风险测绘工程与遥感反演仍须结合外业控制与人工专业复核。 |

<a id="repository-layout"></a>

## 仓库目录总览

| 目录 | 用途说明 |
|---|---|
| `packages/gis/` | 108 项规范 GIS 专业域与工作台插件（及共享运行时辅助包） |
| `packages/bundle/gis-*` | 5 套编译生成的 GIS 工作台 Profile（`gis-core`、`gis-terrain-hydro`、`gis-remote-sensing`、`gis-3d-survey`、`gis-dev-authoring`） |
| `packages/mcp/` | `mcp-client` 注册前策略钩子与 `mcp-qgis-desktop` 桌面连接器 |
| `packages/skill/skill-gis-bundled/` | 挂载 22 项开放标准 Skill 的单一极薄 DSH 注册壳 |
| `skills/` | 22 项符合 `agentskills` 标准的轻量 `SKILL.md` 目录 |
| `deploy/` | 分层 Conda、Pixi 与 OCI Dockerfile 规格（CPU 及 RTX 4060 8 GB GPU 护栏） |
| `scripts/gis-*` | 环境体检（`gis-doctor`）、业务回归（`gis-regression`）、数据契约、整合包校验与 M6 GPU/矩阵/R05 复跑脚本 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 上游 DeepSeek Harness 核心运行时、宿主、Web、CLI 与 Desktop 基础设施 |

## 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)与 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。面向代码智能体，请遵循 [AGENTS.md](AGENTS.md)。

## 上游致谢

Master GIS Harness 基于 [DeepSeek Harness（`dsh`）](https://github.com/deepseek-ai/deepseek-harness)（锁定上游基线 `dsh-v0.2.2-rc.1`，提交 `66491b05e3`）与 [Cordis](https://github.com/cordiverse/cordis) 构建。衷心致谢 DeepSeek AI 上游团队，以及 GDAL/OGR、PROJ、QGIS、GRASS GIS、PDAL、GNU Gama、PySheds 等开源地理空间社区。

<a id="license"></a>

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
