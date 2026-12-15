# Master GIS Harness

[English](README.md) | 中文

[实战展示](#live-showcase) · [按业务选 Profile](#choose-a-profile) · [快速开始](#run) · [设计理念](#why-this-architecture) · [验证状态与边界](#verification-status-and-boundaries) · [仓库目录](#repository-layout) · [许可证](#license)

**Master GIS Harness** 是基于 [DeepSeek Harness（`dsh`）](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 插件内核构建的开源 GIS / 遥感 / 测绘 AI Agent 工作台。项目拒绝把上百个专业脚本粗暴塞进模型上下文，而是通过 **108 项规范 GIS 插件**、**22 项轻量 Skill**、**5 套业务 Profile 与 `.dspack` v3 整合包**，以及**零侵入离线 2D + 3D 空间工作台**，让大模型在受收据约束的工程护栏内完成可验证的地理空间分析。

- **108 项规范 GIS 插件**：完整覆盖矢量/坐标系/拓扑、地形水文、遥感光谱、点云三维与测绘平差，内置 GDAL/OGR、PROJ、QGIS、GRASS GIS、PDAL、GNU Gama、PySheds 本地引擎适配（`packages/gis/*`）。
- **22 项轻量 Skill**：遵循开放 `agentskills` 标准的 `SKILL.md` 作业规范，按业务 Profile 白名单挂载（每套 Profile 模型可见 Skill `≤ 10` 项），大幅降低上下文负担。
- **5 套业务 Profile 与 `.dspack` v3 整合包**：兼顾「原子插件即插即用」与「断网可复装业务整包」（`gis-core`、`gis-terrain-hydro`、`gis-remote-sensing`、`gis-3d-survey`、`gis-dev-authoring`）。
- **离线 2D + 3D 专业工作台**：投影坐标 Canvas 2D 视图（`EPSG:26918`）、精确 FID 双向定位、栅格拉伸/32-bin 直方图与卷帘对比、SHA-256 科学收据徽章，以及零外网隔离沙箱三维 GLB 预览。

![Master GIS Harness 真实工作台全景截图：左侧展示 DeepSeek-Flash 对纽约地铁洪泛筛查的定量结论，右侧展示离线 EPSG:26918 Canvas 2D 地图、高亮 Feature #34 与多图层控制](docs/assets/showcase/00-workbench-hero.png)

*真实模型实测全景（`deepseek-flash` 运行于 `gis-core`）：纽约 MTA 地铁出入口与 PFIRM 洪泛区在 `EPSG:26918` 下的真实空间分析，左侧输出定量受影响统计（`2,120` 个出入口中 `106 / 134 / 164` 个受影响），右侧同步呈现离线投影地图、高亮定位 `Feature #34`（`W 8 St-NY Aquarium`）与多图层图例。*

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="live-showcase"></a>

## 真实业务实战展示

以下 4 组截图均通过 Headless Chromium 直接连接本机真实启动的 `dsh --profile <profile> --no-open` Web 工作台，由真实 **`deepseek-flash`** 模型（`api.deepseek.com`）在真实公开地理数据（NYC MTA + PFIRM、USGS 3DEP Raleigh、Falls Lake Sentinel-2 L2A）上多步自主调用工具完成，无任何 mock 回复或静态占位图。*实测口径说明：因模型服务端工具名语法不接受带点号的工具 ID，实测在 API 边界使用了可逆线缆名映射，DSH 宿主内部原样调度原始注册 GIS 插件。*

### 1. 城市矢量空间分析与洪泛筛查（`gis-core`）

![gis-core 真实工作台截图：左侧列出纽约洪泛筛查 GeoPackage 交付产物，右侧展示解耦属性表、精确 FID #34 高亮联动与多图层图例](docs/assets/showcase/01-nyc-flood-core.png)

- **用户任务**：核查纽约 MTA 地铁出入口与 PFIRM 洪泛区坐标系，统一重投影至 `EPSG:26918`，计算 25 m / 50 m 缓冲区并统计受影响出入口与站点综合体数量，在工作台加载图层并高亮典型命中要素。
- **Agent 自动调用链**：`gis-core` Profile 自动组合 `gis_discover_capabilities`、`skill`、`vector.reproject`、`vector.buffer`、`spatial.relate`、`vector.overlay.intersection` 与 `gis.provenance.query` 完成三批次 `EPSG:26918` 空间叠加（全量 PFIRM 几何在输入准备阶段预先修复投影，以满足原生工具单次 4 MB WKB 护栏）。
- **实测产出与读回结论**：独立读取输出 GeoPackage 核验确认：直接相交 / 25 m / 50 m 累计分别命中 **106 / 134 / 164** 个出入口，覆盖 **30 / 36 / 50** 个站点综合体（总计 2,120 个出入口）；右侧离线 Canvas 2D 地图（见顶部全景图）与解耦属性表双向精准定位 `FID #34`（`W 8 St-NY Aquarium`，附 `a_sha256` 溯源哈希）。

### 2. 流域地形分析、水文淹没与制图交付（`gis-terrain-hydro`）

![gis-terrain-hydro 真实工作台截图：左侧呈现 Raleigh 3DEP DEM 坡度与淹没定量汇总及专题图产物，右侧渲染 raleigh_slope.tif 坡度栅格、2-98 百分位拉伸与完整 32-bin 直方图](docs/assets/showcase/02-raleigh-terrain-hydro.png)

- **用户任务**：基于 Raleigh USGS 3DEP DEM（`224 × 224`，`EPSG:26918`）计算坡度/坡向、运行静水淹没与离线 PySheds 0.5 流域提取，调用 `map.produce` 生成专题成图并打包交付，同时在右侧打开成果预览。
- **Agent 自动调用链**：`gis-terrain-hydro` Profile 依次调度 `terrain.derive`、`hydro.flood_scenario`、`hydro.terrainflow`、`hydro.watershed`、`raster.band_statistics`、`map.create_style`、`map.produce`、`map.compliance_check` 与 `gis.delivery.export`。
- **实测产出与读回结论**：生成坡度（`0.0065°–28.8416°`，49,284 个有效像元均值 `4.4397°`）与坡向栅格；GRASS 静水淹没在 90 m 与 95 m 水位分别映射 **2.2305 km²** 与 **2.8523 km²**（最大水深 `23.247 m`）；全幅 D8 诚实返回 `UNRESOLVED_FLOW` 后，在 `48 × 48` 真实子区经 PySheds 0.5 划定 **82,200 m²**（822 像元）流域；归档专题 PNG/ZIP 交付包，并在工作台渲染 `raleigh_slope.tif` 及完整 32-bin 直方图。

### 3. 哨兵二号双时相植被变化监测与卷帘对比（`gis-remote-sensing`）

![gis-remote-sensing 真实工作台截图：左侧给出哨兵二号季节 NDVI 变化定量表格与交叉校验，右侧以 Swipe 卷帘模式对比冬夏两期 NDVI 并展示 32-bin 直方图](docs/assets/showcase/03-sentinel2-ndvi-swipe.png)

- **用户任务**：读取 Falls Lake 区域 T1（`2024-02-19` 落叶期）与 T2（`2024-08-27` 盛叶期）Sentinel-2 L2A 波段，按 `scale=0.0001, offset=0` 定标并结合 `SCL` 掩膜计算两期原生 NDVI 与变化差值，在工作台进行双时相卷帘对比。
- **Agent 自动调用链**：`gis-remote-sensing` Profile 调用 `raster.inspect`、`raster.spectral_index`、`raster.change_detect`、`raster.band_statistics`、`gis.provenance.query` 与 `gis_ext_gdal_ogr.run`，并在执行变化检测前按文件哈希对原生 NDVI 产物做显式核准。
- **实测产出与读回结论**：在 **65,529** 个共同有效像元（7 个排除）上，夏冬平均 ΔNDVI 为 **`+0.17378`**，其中显著增绿（`≥ +0.05`）**49,058** 像元、稳定 **10,600** 像元、下降 **5,871** 像元；右侧栅格工作室呈现清晰的冬/夏双时相 **Swipe** 卷帘对比线与完整 32-bin 直方图。*（诚实定标说明：本地上游 STAC 基线记录偏移量为 `-0.1`，上述数值对应本次按要求执行的零偏移敏感性分析口径。）*

### 4. 三维地形网格化与离线沙箱预览（`gis-3d-survey`）

![gis-3d-survey 真实工作台截图：左侧呈现 DEM 转 GLB 的地理定位收据与顶点数三角面核验，右侧在隔离零外网沙箱中渲染 Raleigh 三维地形网格并显示 Receipt VERIFIED](docs/assets/showcase/04-3dep-3d-sandbox.png)

- **用户任务**：将 Raleigh 3DEP DEM 转为 `≤ 4 MiB` 的静态 GLB 网格（附局部米制地理定位收据），生成离线 `3d-web` 三维场景并在右侧隔离沙箱中交互展示。
- **Agent 自动调用链**：`gis-3d-survey` Profile 串联 `three_d.convert_surface`、`three_d.web.prepare_viewer` 与 `gis.provenance.query`，先授权核验目标 GLB 的精确 SHA-256 哈希，再发布离线查看器。
- **实测产出与读回结论**：生成 **1.71 MiB**（`1,796,172` 字节）静态 GLB，经读回确认包含 **50,176** 个顶点与 **99,458** 个三角面，绑定 `LOCAL:raleigh` 局部米制锚点（`EPSG:26918` 原点 `167365, 3964795, 71.752632 m`）；右侧 `<iframe sandbox="allow-scripts">`（`connect-src 'none'`）显示绿色 **`Receipt VERIFIED`** 并完全离线渲染可交互 WebGL2 三维地形。

<a id="choose-a-profile"></a>

## 按你的业务选 Profile

根据任务场景直接选择对应预编译 Profile，每套 Profile 仅挂载该领域所需插件与 `≤ 10` 项模型可见 Skill，启动即用、响应更稳：

| 我要做什么？ | 选哪个 Profile | 推荐启动命令 | 典型产出 |
|---|---|---|---|
| 矢量叠加、坐标系转换、拓扑修复、洪泛筛查与二维地图浏览 | `gis-core` | `pnpm dsh --profile gis-core` | 重投影 `.gpkg`、缓冲/相交图层、FID 双向联动预览 |
| DEM 坡度/坡向、静水淹没、PySheds 流域提取与专题制图交付 | `gis-terrain-hydro` | `pnpm dsh --profile gis-terrain-hydro` | 坡度/坡向/水深 `.tif`、流域边界、专题 `.png` / `.zip` |
| 多光谱波段分析、Sentinel-2 原生 NDVI、变化检测与卷帘对比 | `gis-remote-sensing` | `pnpm dsh --profile gis-remote-sensing` | 原生指数与 `ΔNDVI` `.tif`、变化分级图、卷帘与直方图 |
| 点云处理（PDAL）、DEM 转 GLB 三维网格、离线三维沙箱与测绘平差 | `gis-3d-survey` | `pnpm dsh --profile gis-3d-survey` | `≤ 4 MiB` 静态 `.glb`、地理定位收据、离线沙箱 `viewer.html` |
| 开发新 GIS 插件、编写 `SKILL.md`、配置 MCP 策略与打包 `.dspack` | `gis-dev-authoring` | `pnpm dsh --profile gis-dev-authoring` | 通过校验的插件清单、Skill 包与 `.dspack` v3 整合包 |

*无头或 SSH 服务器环境可在上述命令末尾追加 `--no-open`。上述 4 个垂域 Profile 及全能包 `gis-pack-workbench-all` 亦同步编译为可断网复装的 `.dspack` v3 整合包。*

<a id="run"></a>

## 快速开始

**环境前提（主要实测平台）**：Linux（`x86_64`），需安装 `Node.js >= 24.9.0`、`pnpm@11.28.5`、`Bubblewrap`（`bwrap`）与 `jq`，以及参考系统 GIS 引擎（含 GDAL/OGR 与 PROJ `proj.db` 的 Python 3、NumPy、SciPy、Matplotlib、Pillow、QGIS `qgis_process`、GRASS GIS、PDAL、GNU Gama 与 PySheds 0.5）。

<a id="run-from-source"></a>

4 步从源码跑起来：

1. 冻结依赖安装并构建全部工作区包

```sh
pnpm install --frozen-lockfile && pnpm run build
```

2. 执行只读宿主机体检，检查各 GIS Profile 引擎就绪情况

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

3. 启动 GIS 工作台 Profile（默认监听 http://127.0.0.1:3080；无头/SSH 环境追加 --no-open）

```sh
pnpm dsh --profile gis-core
```

**4. 在浏览器中配置模型 API 与工作区**：打开 `dsh` 输出的本地 Web UI 地址，选择一个本地工作区目录并在界面中配置你的大模型 Provider 凭据（严禁将 API Key 提交到 Git）。详细步骤见 [Web UI 指南](docs/user/guide/index.zh.md)。

<details>
<summary>展开查看：业务回归测试、M6 科学基准与分层运行时规格</summary>

- **真实业务回归（纽约洪泛筛查 + Raleigh 地形水文与制图）**：详见 [GIS 业务回归指南](scripts/gis-regression/README.zh.md)（`scripts/gis-regression/run-all.sh`）。
- **只读宿主机环境体检说明**：详见 [GIS 环境诊断](scripts/gis-doctor/README.zh.md)。
- **M6 离线 GPU 边界、108 插件跨平台矩阵与 R05 科学精度基准**：

```sh
node scripts/gis-m6/verify-gpu-backends.mjs
node scripts/gis-m6/audit-platform-matrix.mjs
node scripts/gis-m6/run-r05-benchmarks.mjs
```

- **声明式 Conda / Pixi / OCI 部署规格**：见 `deploy/README.md`（覆盖 `gis-runtime-core`、`gis-runtime-rs`、`gis-runtime-3d-cpu` 及带 RTX 4060 8 GB 显存护栏的 `gis-runtime-3d-gpu`）。

</details>

<a id="why-this-architecture"></a>

## 为什么这样设计？

1. **为什么不把 108 个工具一次全塞给模型？（固定小工具集 + 按需发现 + `SKILL.md` 轻量化）**：把上百个专业 GIS 工具的 Schema 一次性注入系统提示词，不仅 Token 成本飙升，还会导致模型选错参数。Master GIS Harness 为每套 Profile 裁剪出固定精简工具面，配合只读 `gis_discover_capabilities` 与 `agent/pre-step` 动态上下文桥接，并将作业规范沉淀为 22 项开放 `agentskills` 格式的轻量 `SKILL.md`（每套 Profile 模型可见 `≤ 10` 项，外加仅限用户显式触发的 `skill-gis-environment-diagnosis`）。
2. **即插即用与 `.dspack` v3 业务整合包双层分发**：借鉴 HDSL / PackForge 生态思路，由 `gis-bundle-manifest` 单一声明源同步编译原子 Cordis 插件包与 5 套 `.dspack` v3 业务整包，同时保持对上游 `apps/web` 主壳的零侵入。
3. **为什么坚持离线投影、未知 CRS 拒绝与 SHA-256 科学收据防幻觉？**：GIS 分析最危险的错误是静默假设坐标系或凭空编造面积统计。工作台强制使用离线投影 Canvas 2D 视图、对缺失 CRS 的图层叠加直接显式拒绝、校验跨插件数据契约，并为成果绑定 SHA-256 溯源哈希与科学状态徽章（缺证即显式标为 `UNKNOWN`，验真才标 `VERIFIED`）。
4. **为什么采用沙箱隔离执行与三维零外网预览？**：重型空间引擎通过 Bubblewrap（`bwrap`）在隔离本地 Worker 中执行；MCP 连接器经 `mcp-client` 注册前 Schema/白名单/漂移撤销门控，并在原生 `gis-ext-qgis-processing` 与 `mcp-qgis-desktop` 间执行 C03 任务级互斥；三维 GLB 场景在 `<iframe sandbox="allow-scripts">` 与 `connect-src 'none'` 零外网沙箱中渲染。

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

<a id="verification-status-and-boundaries"></a>

## 验证状态与边界声明

Master GIS Harness 严格遵循诚实分账原则，将工程构建、离线契约、真实宿主业务实验与科学精度基准独立计分，绝不混同：

- **已实测通过（`PASS`）**：Linux 离线冻结安装与 10/10 构建门禁；108 项规范插件与 E1–E5 真实宿主工作流（含上方 `deepseek-flash` 实测、真实 QGIS 3.44.12 + C03 互斥及 Playwright 2D/3D E2E）；22 项轻量 Skill（L1/L2）与 5 套 `.dspack` v3 整合包在 `bwrap --unshare-net` 断网空缓存下复装通过。
- **部分范围 / 诚实分账**：D01–D07 跨插件数据契约 51/51 独立通过（本机运行时 D01/D04/D05/D06 `PASS`，D03 `PASS_WITH_CALLER_JOIN`，D02/D07 因缺少可选离线 wheel 记为 `PARTIAL` 并安全拒绝）；R05 科学精度基准独立于工程 PASS，当前 5 领域为 `PARTIAL_SCOPE_PASS`。
- **明确暂缓或仅护栏已验**：云端连接器（`earth-engine`、`ogc-processes`）当前 `DEFERRED_BY_USER`；重型 GPU 外部后端（COLMAP、ODM、遥感 GeoAI）已完成 RTX 4060 8 GB 显存护栏与 9/9 拒绝清理检查，但需自行提供准入 CUDA wheel/OCI 镜像方能放行（`BACKEND_ARTIFACT_ABSENT`）；macOS/Windows 支持矩阵为源码静态审计口径（`STATIC_AUDIT_ONLY`）。

<details>
<summary>展开查看：完整 10 维度验证边界矩阵与三矩阵分发兼容分账</summary>

| 验证维度 | 当前状态 | 实测范围与明确边界 |
|---|---|---|
| **离线冻结安装与构建** | 已实测（`PASS`） | Linux 环境下 `pnpm install --frozen-lockfile --offline` 与 10/10 构建门禁全绿。 |
| **108 规范插件与 E1–E5 业务实验** | 已实测（`PASS`） | 覆盖纽约洪泛筛查、Raleigh 20/20 水文与制图交付、Sentinel-2 原生 NDVI、三维 CPU→GLB、真实 QGIS 3.44.12 E5 与 C03 互斥、Playwright 二维/三维浏览器 E2E 及真实 `deepseek-flash` 实战录屏。 |
| **22 项轻量 Skill 与 5 套 `.dspack` v3** | 已实测（`PASS`） | L1 静态检查 22/22、L2 真实 DSH 离线加载、User-only 拒绝边界及 `bwrap --unshare-net` 断网空缓存复装全部通过；成对 L3 盲评依赖外部模型服务。 |
| **D01–D07 跨插件数据契约** | 诚实分账通过 | 51/51 独立契约通过；本机运行时 D01/D04/D05/D06 为 `PASS`，D03 为 `PASS_WITH_CALLER_JOIN`，D02/D07 为 `PARTIAL`（缺离线 PyCOLMAP/NumPy 2.4.6/PySAL wheel，外部缺失二进制均安全拒绝）。 |
| **R05 科学精度基准（5 领域）** | 部分范围实测（`PARTIAL_SCOPE_PASS`） | 独立于工程 PASS；已实测遥感配准、Sentinel-2 L2A 反射率解码与 NDVI（大气反演未验收）、D8 水文汇流（Raleigh 固定裁片与解析斜面）、RINEX 3.04/2.11 头文件与时间（`ext-rtklib` 缺失）及 PDAL 2.9.3 SMRF 合成标注 LAS 地面滤波。 |
| **云端连接器（`earth-engine`、`ogc-processes`）** | 暂缓（`DEFERRED_BY_USER`） | 离线契约与本地打包已验；真实云端账号与远端服务在线联调当前暂缓。 |
| **GPU 外部重型后端（COLMAP、ODM、遥感 GeoAI）** | 护栏与拒绝边界已验（`BACKEND_ARTIFACT_ABSENT`） | 已完成 RTX 4060（8 GB CUDA）硬件探测、8 GB 显存护栏规格（`deploy/`）、9/9 拒绝清理检查（0 泄漏）与 4/4 遥感 CPU 路径实测；完整 GPU 运行时放行需自行准备准入的离线 CUDA wheelhouse / OCI rootfs 并完成本机 OOM 与数值对照实测。 |
| **跨平台支持矩阵（108 项插件）** | Linux 实测 / 非 Linux `STATIC_AUDIT_ONLY` | 基于 108 项规范插件源码静态审计：Linux **106 原生 / 2 仅远端 / 0 拒绝**；macOS 与 Windows 各 **12 原生 / 96 仅 Linux 容器或远端 / 0 拒绝**（静态审计口径，未在真 macOS/Windows 宿主机运行）。 |
| **HDSL / PackForge 外置 CLI** | 可选集成（`PENDING_HOST_TOOL`） | `.dspack` v3 / `manifest v5` 协议本地闭环与搬迁已验；完整 GIS Fork 工作台当前通过 `pnpm dsh --profile <name>` 或容器启动。 |
| **科学声明与工程边界** | 受控收据绑定 | 所有自动产出默认绑定文件哈希收据与科学状态徽章（缺证显式标为 `UNKNOWN`）；高风险测绘工程与遥感反演仍须结合外业控制与人工专业复核。 |

- **三矩阵独立兼容分账**：分别独立验证（1）Stock 上游 DSH 原子即插即用白名单（3 项纯宿主包）；（2）Pinned GIS Fork 5 套 `.dspack` v3 整合包（在 `bwrap --unshare-net` 断网、空缓存与空 `DSH_HOME` 下完成全量复装）；（3）`.dspack` v3 / `manifest v5` 协议本地往返与路径搬迁。

</details>

<a id="repository-layout"></a>

## 仓库目录总览

<details>
<summary>展开查看仓库目录结构</summary>

| 目录 | 用途说明 |
|---|---|
| `packages/gis/` | 108 项规范 GIS 专业域与工作台插件（及共享运行时辅助包） |
| `packages/bundle/gis-*` | 5 套编译生成的 GIS 工作台 Profile（`gis-core`、`gis-terrain-hydro`、`gis-remote-sensing`、`gis-3d-survey`、`gis-dev-authoring`） |
| `packages/mcp/` | `mcp-client` 注册前策略钩子与 `mcp-qgis-desktop` 桌面连接器 |
| `packages/skill/skill-gis-bundled/` | 挂载 22 项开放标准 Skill 的单一极薄 DSH 注册壳 |
| `skills/` | 22 项符合 `agentskills` 标准的轻量 `SKILL.md` 目录 |
| `deploy/` | 分层 Conda、Pixi 与 OCI Dockerfile 规格（CPU 及 RTX 4060 8 GB GPU 护栏） |
| `scripts/gis-*` | 环境体检（`gis-doctor`）、业务回归（`gis-regression`）、数据契约、整合包校验与 M6 GPU/矩阵/R05 复跑脚本 |
| `docs/assets/showcase/` | 轻量化压缩的真实模型 Headless 浏览器实战截图 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 上游 DeepSeek Harness 核心运行时、宿主、Web、CLI 与 Desktop 基础设施 |

</details>

## 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)与 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)。面向代码智能体，请遵循 [AGENTS.md](AGENTS.md)。

## 上游致谢

Master GIS Harness 基于 [DeepSeek Harness（`dsh`）](https://github.com/deepseek-ai/deepseek-harness)（锁定上游基线 `dsh-v0.2.2-rc.1`，提交 `66491b05e3`）与 [Cordis](https://github.com/cordiverse/cordis) 构建。衷心致谢 DeepSeek AI 上游团队，以及 GDAL/OGR、PROJ、QGIS、GRASS GIS、PDAL、GNU Gama、PySheds 等开源地理空间社区。

<a id="license"></a>

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
