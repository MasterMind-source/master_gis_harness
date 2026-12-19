# Master GIS Harness

**智能体编排 GIS 分析，用户离线复核，交付成果可追溯。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![109 GIS plugins](https://img.shields.io/badge/GIS_plugins-109-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![18 offline packs](https://img.shields.io/badge/offline_packs-18-21618c)](#packs)

[English](README.md) | 中文

[概述](#why) · [架构](#why-this-architecture) · [分业务打包](#packs) · [任务配置](#choose-a-profile) · [快速开始](#run) · [实战展示](#live-showcase) · [实测验证](#validation) · [仓库目录](#repository-layout) · [参与贡献](#contribute) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本项目处于实验阶段，可以执行命令。请使用可丢弃的环境和数据副本，启动前检查沙箱配置与费用上限。使用托管模型可能会发送任务数据并产生费用。

<a id="why"></a>

## 1 · 项目概述与核心目标

Master GIS Harness 是基于 DeepSeek Harness（DSH）和 Cordis 构建的开源 AI 智能体地理空间工程工作台。任务配置指定会话可用的工具和技能。智能体规划步骤，GIS 引擎执行计算，用户可以离线查看成果并核验文件来源。

1. **组合 GIS 引擎。** 本地适配器对接 GDAL/OGR、PROJ、QGIS、GRASS GIS、PDAL 和 PySheds。桌面与云端连接器须单独获准。
2. **让智能体编排多步分析。** 模型发现可用操作、规划步骤依赖、调用不同引擎，再根据结构化错误修正输入。适配器负责拼装各引擎的命令，提示词只需描述任务和约束。
3. **保障执行安全、规则确定、结果可核验。** 计算前检查坐标参考系（CRS）、单位和资源预算，执行时可用 `bwrap` 与 `fs-sandbox` 隔离，交付时按 SHA-256 收据核对文件并在工作台离线复核。

<a id="why-this-architecture"></a>

## 2 · 总体架构与核心设计

### 2.1 · 五层架构

```mermaid
flowchart TD
  A["1 · Agent and host orchestration · DSH + Cordis"] -->|Task| B["2 · Task profile and skills"]
  B -->|Admitted tools| C["3 · GIS plugins and engine adapters"]
  C -->|Typed call| D["4 · Isolation, guardrails and receipts"]
  D -->|Files and hashes| E["5 · Offline workbench and distribution"]
  E -.->|Reinstall profile| B
```

| 层次 | 职责 |
|---|---|
| 1 · 智能体与宿主 | DSH 管理会话与工具调用，Cordis 注册插件并绑定服务。 |
| 2 · 任务配置与技能 | 配置选定操作范围，技能说明任务的前置条件、执行顺序和检查方法。 |
| 3 · 分层插件与适配器 | 插件定义输入输出，适配器将其映射为本地引擎参数或获准的远端请求。 |
| 4 · 隔离、护栏与来源追踪 | 策略限定访问范围与计算规模，收据把工具调用和产物文件关联起来。 |
| 5 · 离线工作台与分发 | 在本地复核并导出成果，可复用的任务配置单独打包分发。 |

GIS 优先的精简架构保留 DSH 会话运行时，按任务收窄模型可见的工具范围。共享依赖仍可包含开发工具。运行时禁用 PTC 和通用 shell 派发。模型只看到选定的工具。Web 文件树可将 Shapefile 伴生文件分组、按需展开 GeoPackage 图层，也可切回原始文件列表。

### 2.2 · 分层插件体系

[GIS 目录](packages/gis/plugin-catalog/)收录 **109 项规范插件和 124 个工具定义**。一套配置可以跨层选用插件，宿主另行检查可用性和权限。

| 层级 | 能力与分工 |
|---|---|
| **L0 · 共享运行时与基础设施** | [工作区发现与分页](packages/gis/data-workspace/)、元数据索引、栅格与矢量共用运行时、资源限额、收据校验及附带 SHA-256 摘要的 ZIP 交付。[离线工作台](packages/gis/data-preview/)支持二维地图、栅格卷帘（Swipe）、PNG 和三维预览。 |
| **L1 · 通用空间处理** | 坐标重投影、矢量属性清洗、拓扑检查、几何处理、叠加和空间连接。支持栅格检查、[波段与分区统计](packages/gis/raster-statistics/)、栅格代数和重分类。 |
| **L2 · 业务分析与引擎适配** | 多光谱指数与变化检测，地形因子、剖面、通视、[静水位淹没筛查](packages/gis/hydro-flood/)与流域分析，空间插值与回归，专题制图与合规检查。地形表面可转为 GLB，在 WebGL2 沙箱中查看。本地适配器对接 GDAL/OGR、QGIS、GRASS GIS、PDAL 和 GNU Gama。 |
| **L3 · 外部桌面与云连接器** | 宿主按策略授权 [QGIS Desktop 的 MCP 连接器](packages/mcp/mcp-qgis-desktop/)。同一任务中，桌面连接器与本地 PyQGIS 处理互斥。远端连接器对接 GEE 和 OGC Processes。 |

#### 六大业务领域与引擎集成矩阵

| 领域 | 操作与底层引擎 | 任务配置或额外部署 |
|---|---|---|
| 矢量与空间分析 | GDAL/OGR、PROJ 处理数据转换，QGIS/PyQGIS 生成缓冲区并做[空间连接](packages/gis/spatial-join/README.zh.md) | `gis-core` |
| 多光谱遥感 | GDAL、NumPy 处理掩膜反射率、[McFeeters NDWI](packages/gis/rs-spectral/) 和分区统计 | `gis-remote-sensing`，须授权影像 |
| 地形与水文 | GDAL Horn 坡度、NumPy/SciPy 数值分析、GRASS GIS 与 PySheds 汇流和流域分析 | `gis-terrain-hydro`，按需启用水文工具 |
| 专题制图与合规 | PyQGIS 排版、PNG 检查、ZIP 交付前规则核验 | `gis-core` 或 `gis-terrain-hydro` |
| 三维、点云与测绘 | WebGL2 网格拾取、[PDAL](packages/gis/ext-pdal/README.zh.md) LAS 统计、[GNU Gama](packages/gis/survey-adjustment/) 水准平差 | `gis-3d-survey` 处理网格，PDAL 与 Gama 单独配置 |
| 桌面与云连接器 | 经 MCP 连接的 QGIS Desktop、Google Earth Engine（GEE）和 OGC Processes | `gis-dev-authoring` 提供接入指南，连接器单独启用 |

### 2.3 · 技能驱动的智能体编排

每套源码配置从 22 份内置 `SKILL.md` 作业指南中向模型开放至多 10 份。技能说明任务所需的输入、操作和复核方法。

1. **预先注入工作区信息。** 首次请求前，[上下文桥接插件](packages/preset/gis-context-bridge/)按容量限制注入已授权文件、可用的 CRS 与空间范围、已选业务包、工具和技能清单。
2. **两级按需激活。** 业务包选择限定可用能力范围。包内通过 `gis_set_active_tools` 指定下一步要开放的全部延迟加载工具，传入空列表即可撤销。[能力发现](packages/gis/agent-tool-discovery/)不会授予权限。
3. **选择算子。** 复合算子可在一次调用中完成归一化与加权评分。需要中间成果或空间假设不同时，分步执行。
4. **读取实测值。** 对于输出 `gis.receipt.v2` 的工具，工作台按固定规则将 `verifiedFacts` 中的实测值和单位渲染成交付卡。其他结论需对照成果文件复核。

<a id="packs"></a>

### 2.4 · 任务配置编译与离线分业务打包

[`profiles.json`](packages/gis/bundle-manifest/profiles.json) 统一声明五套配置的工具、可选插件与技能清单。[`compile.mjs`](packages/gis/bundle-manifest/compile.mjs) 在 `packages/bundle/gis-*/` 下生成 `bundle.json` 与 `cordis.patch.yml`，打包程序也从同一份定义读取配置。

| 配置启用方式（与运行验证分级相互独立） | 操作者需要提供什么 |
|---|---|
| `A` · 原厂默认 | 选择内置配置和工作区，备齐本地依赖即可使用默认工具。 |
| `A*` · 条件授权 | 指定获准的光谱数据，或按 SHA-256 授权查看单个 GLB。文件内容改变后摘要随之改变，需要重新授权。 |
| `B` · 按需扩展 | 为具体操作配置专业插件、引擎和数据访问权限。 |

[按业务均衡拆分的发行包](packages/gis/bundle-manifest/packs/)共 **18 个 `.dspack`**（格式 v3、清单 v5、`gis-composition`）。1 个基础包、7 个核心包和 3 个扩展包分管 **107 项本地插件**，各插件只归属一个包。1 个旗舰包和 6 个场景微预设引用这些包。Earth Engine 和 OGC Processes 两项云端能力暂缓接入。

启动器自动加入基础包，使用独立信任的公钥核验 SHA-256 索引的 Ed25519 签名，逐包验证后再组合。旗舰包不含 `gis-pack-geoai-dev`。该扩展须直接选择，每次验证或启动时均需授权，脚本另行审批。

按运行验证范围分级，**A 级**覆盖 80 项插件的主要算法或服务流程，**B 级**覆盖 26 项插件的限定适配、准备或检查步骤。GeoAI Lab [单独评估](#verification-status-and-boundaries)。分级仅说明已运行的操作范围，科学精度取决于数据和任务。

**任务清单，非独立 `.dspack` 安装包。** [洪泛初筛](scripts/gis-pack/tasks/flood-screening.json)复用 `gis-terrain-hydro`，[双期水体监测](scripts/gis-pack/tasks/bi-temporal-water.json)复用 `gis-remote-sensing`。运行 `node scripts/gis-pack/tasks.mjs` 校验并列出步骤、技能和预期成果。

本地引擎按 [`deploy/`](deploy/) 中的 Conda、Pixi 或 OCI 规格单独部署，再用 [`gis-doctor`](scripts/gis-doctor/) 逐套检查宿主环境。调用云服务仍需联网并取得授权。

### 2.5 · 安全隔离、执行护栏与可核验交付

- **本机隔离。** Linux 通过本机 `bwrap` 限制进程写入。默认工作区策略仍允许读取宿主文件，可用 `DSH_FS_READ_ROOTS` 限制原生文件读取范围。超时或取消会触发后端进程组清理。
- **校验失败即停止。** 操作要求明确 CRS 或单位时，缺少依据就停止。输入文件大小、顶点数或像元数超过该工具的限额时，工作进程拒绝执行。
- **离线三维复核。** WebGL2 查看器在 `sandbox="allow-scripts"` 的 iframe 中运行，内容安全策略通过 `connect-src 'none'` 禁止查看器脚本对外建立连接。
- **核验交付。** 验收前核对生成文件的调用 ID，重新计算文件的 SHA-256 摘要并与收据比对。摘要一致可确认文件身份，科学有效性还需独立证据。

### 2.6 · 从点选到交付

在右栏选中要素，将它作为附件发到对话，再回到右栏打开结果。服务端把一次性随机数（nonce）绑定到调用者、会话、请求、工作区版本、文件摘要、选择内容和 CRS，防止重放。三维查看器接收拾取结果前，会核对 iframe 窗口身份、载入代次、会话随机挑战和对象授权。

可选的视觉探针只发送内联 PNG。探针通过后，可在 `map.produce` 收据提交后独立复核一次地图。复核失败时原收据仍然有效。

四套业务配置默认加载 `project-session`。跨会话复用白名单内工具的产物时，需要重新授权。交付包含 GPKG 和 PNG 的混合 ZIP 前，宿主重新核验授权、原始事件、修订号、文件身份和磁盘文件当前的 SHA-256 摘要。

### 2.7 · 批量处理

将已验证的会话冻结为 `workflow.v1.json`。Web 宿主以单租约运行采用 WAL 模式的 SQLite 队列。关闭浏览器后队列继续执行。发布结果不明时暂停，等待人工对账。

代理执行预算硬上限，计入尚未结算的预留额。异常值守只向模型发送错误码、数值和不透明 ID。每件最多调用一次，整批最多五次，重试也计入限额。缺少 CRS 的输入直接隔离。

### 2.8 · 自由 GeoAI 实验室与受限训练监控

[`gis-geoai-lab`](packages/gis/geoai-lab/README.zh.md) 在离线 CPU 环境中运行逐次批准的 Python 脚本。使用 `gis_geoai_kit` 在切片前按空间划分场景，记录填充量，再通过含旋转项的仿射变换将预测结果回投到源影像。

在 RTX 4060 上，只有获准的训练器可使用隔离的 GPU 工作进程。`APPROVED_TRAINER_SOFT_BUDGET` 监测显存，超限时请求取消任务，不提供硬件级显存分区。独立 CPU 工作进程使用留出数据评估模型，目标检测使用固定的 ONNX 计算图，线性模型使用 safetensors 纯张量权重。

[训练监控](packages/schedule/schedule/README.zh.md)优先执行确定性检查。显存超限或心跳丢失会触发取消。得分停滞、过拟合或定时器到期可触发只读 AI 建议。冷却时间、费用预算和每项任务最多 5 次调用的限制在重启后仍生效。模型无权修改训练参数。

<a id="choose-a-profile"></a>

## 3 · 任务配置与快速开始

### Route C 桌面与命令行启动器

[Tauri 桌面启动器](apps/gis-launcher-desktop/README.zh.md)与[命令行启动器](packages/gis/launcher-core/README.zh.md)共用同一内核。Linux 可选原生或 OCI 运行模式。Windows 10 使用 WebView2 和启用 Linux 后端的 Docker Desktop。Windows 桌面和凭据存储可用。完整工作流使用了适配后的部署，原版发行包仍需端到端确认。

1. 配置启动器私有目录、宿主策略、可信构建、已签名业务包目录、公钥与系统凭据存储。
2. 创建实例，选择运行模式和业务包，检查宿主环境并验证组合。补齐依赖后再启动。
3. 打开工作台，使用数据副本。各实例的工作区和主目录相互独立，用量和宿主预算统一核算。完成后停止实例。

### 源码启动配置

| 任务配置 | 典型任务 | 模型可见技能数 |
|---|---|---:|
| `gis-core` | GeoPackage 清洗、缓冲与空间连接 | 8 |
| `gis-terrain-hydro` | 地形剖面、汇流与淹没筛查 | 8 |
| `gis-remote-sensing` | 光谱指数与双期对比 | 10 |
| `gis-3d-survey` | GLB 转换、检查与点位拾取 | 7 |
| `gis-dev-authoring` | 插件、技能与业务包开发 | 6 |

<a id="run"></a>

请在 Linux x86_64 主机的仓库根目录执行以下命令。安装专业工具前，先按[环境规格](scripts/gis-doctor/env-spec.json)核对所选配置的依赖。

### 系统依赖

| 范围 | 依赖 | 用途与要求 |
|---|---|---|
| 源码构建 | Node.js ≥ 24.9.0、`pnpm@11.28.5` | 安装依赖并构建工作区 |
| Linux 隔离 | Bubblewrap（`bwrap`）、用户命名空间、`/proc`、`prlimit`、libseccomp | 隔离工作进程，支持需要过滤系统调用的后端 |
| 本地 GIS | Python 3、GDAL/OGR Python 绑定、含 `proj.db` 的 PROJ、NumPy、Pillow | 栅格与矢量读写、坐标转换、数组及图像处理 |
| QGIS 与制图 | `qgis_process` 或 `qgis`、PyQGIS（`qgis.core`）、fontTools、中日韩字体 | 核心、地形和开发配置要求安装 QGIS。制图时还须核对 Python 绑定和字体。 |
| 水文 | GRASS GIS、PySheds 0.5 | 地形配置要求 GRASS，流域工具还需要 PySheds。 |
| 专业工具 | PDAL、GNU Gama、SciPy、Matplotlib | 分别用于点云处理、测量平差、数值计算和绘图 |

<a id="run-from-source"></a>

### 从源码启动的四个步骤

1. **构建工作区。** 使用项目指定的包管理器版本与锁文件。离线安装需要本地已有 pnpm 包缓存。

   ```sh
   pnpm install --frozen-lockfile
   pnpm run build --serial
   ```

2. **运行 [gis-doctor](scripts/gis-doctor/README.zh.md)。** 补齐必需依赖，确认所选配置显示 `ready`。即使配置已就绪，PySheds 等可选依赖仍可能显示 `warn`，相应工具可能无法使用。

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **启动任务配置。** 将 `GIS_WORKSPACE_ROOT` 指向存放输入副本的专用目录，默认值为启动目录。可将 `gis-core` 换成所选配置，无图形界面时追加 `--no-open`。

   ```sh
   mkdir -p "$HOME/gis-work"
   export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
   export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
   pnpm dsh --profile gis-core
   ```

4. **打开 `dsh` 输出的本地地址。** 在 [Web 界面](docs/user/guide/index.zh.md)选择同一目录，在**设置 → 模型**配置服务提供方，再描述所需结果。请勿将凭据提交到 Git。

切换配置时，请按 [GIS 环境诊断指南](scripts/gis-doctor/README.zh.md#run-diagnostics)停止旧进程，确认端口释放后执行 `dsh --profile <profile>`。用新地址重新认证并新建会话。

### 提示词示例

**使用 `gis-core`** · “检查 `entrances.gpkg` 的坐标系与单位。如果是以米为单位的投影坐标系，请逐个入口生成 50 米缓冲区，保留原始编号并显示结果图层。”

**使用 `gis-terrain-hydro`** · “检查 `dem.tif`，缺少高程单位时先向我确认。以度为单位计算坡度，说明直方图使用了多少个有效像元。”

**使用 `gis-dev-authoring`** · “生成一个统计 WGS84 点数并返回包围框的 TypeScript 插件，试跑样例并列出待审文件。”

从源码启动后，`gis_author_trial` 可按简短描述生成 ESM JavaScript 插件模板、可编译为 `dist/index.js` 的 TypeScript 插件模板，或用于只读盘点工作区的自定义工作台清单。请使用仓库外的工作区。

试跑在 `bwrap` 隔离的临时 `DSH_HOME` 中执行，检查私有文件访问、仓库写入、环境变量和对外连接。卸载后工具注册数归零，保留文件供人工复核。生产宿主不会加载生成的代码。

<a id="live-showcase"></a>

## 4 · 离线工作台实战展示

点击图片可查看原始分辨率。预览标记为 `UNKNOWN` 表示缺少与之绑定的科学核验收据。

### 下曼哈顿矢量关联

230 个 MTA 地铁入口中，19 个原始点位落入初步划定的洪泛区。可与下方 Windows 示例的 50 米缓冲区对照。两例均使用纽约市交通局、NYC Open Data 和 FEMA 初步洪泛图数据，仅供初筛。

![洪泛面上的入口点位与联动属性表](docs/assets/showcase/01-vector-join.png)

### 点选高程带改图

在罗利样区点选 90–100 米高程带，回传给智能体。新图用玫红色突出 12,195 个像元，原图保留。

![改色后的罗利分层设色图](docs/assets/showcase/02-map-selection.png)

### 卷帘对比两档水位

在这幅 USGS 3DEP 高程栅格上，水位从 90 米升至 95 米，连通淹没面积增加 62.18 公顷。两个情景的湿区均触及栅格边界，垂直基准尚未核实，静水对比仅供初筛。

![两幅水深栅格之间的卷帘分隔线与直方图](docs/assets/showcase/03-flood-swipe.png)

<details>
<summary>展开遥感、三维、GeoAI 与跨平台示例</summary>

### 按需激活植被掩膜工具

激活植被专题工具后，Landsat 8 影像的 65,534 个有效像元中有 41,956 个满足 NDVI ≥ 0.5。它们属于植被候选区，认定森林还需其他依据。

![植被掩膜与原始指数对照](docs/assets/showcase/04-vegetation-mask.png)

### 在三维地表上拾取点位

旋转离线 WebGL2 视图，在罗利地形网格上拾取点位。由 USGS 3DEP 生成的 GLB 含 50,176 个顶点和 99,458 个三角面。

![地形网格与 WebGL2 拾取信息](docs/assets/showcase/05-terrain-webgl2.png)

### 在 RTX 4060 上监控训练

监控面板记录了 40 轮训练中的 4 次只读巡检。第 21 轮的切片验证得分最高。使用检测结果前还需单独评估整景表现。

![训练损失、验证得分与受限的 AI 建议](docs/assets/showcase/06-training-monitor.png)

### 回到源影像核对检测框

在留出的里戈场景上，对照黄色虚线预测框与青色参考轮廓，在同一比例尺下检查命中与误检。影像和标注来自 [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings)（2026，Apache-2.0）。

![建筑检测结果回投到卫星影像的四处局部视图](docs/assets/showcase/07-building-footprints.png)

### 在 Linux 启动器中选择业务包

启动实例前，检查原生运行环境，为地形工作区选择业务包，并查看各实例的共享用量。

![Linux 实例配置与业务包选择](docs/assets/showcase/08-launcher.png)

### 在 Windows 10 上复核缓冲区叠加

此例使用适配后的 OCI 部署。230 个入口中有 43 个入口的 50 米缓冲区与洪泛面相交。一个缓冲区可能与多个面相交，因此共有 56 对匹配。

![Windows 工作台中的地铁入口缓冲区与洪泛面](docs/assets/showcase/09-windows-workbench.png)

</details>

<a id="validation"></a>

## 5 · 性能与精度

<a id="scorecard"></a>

### 五项同输入任务对比

使用同一 `deepseek-flash` 模型和相同输入，分别完成入口缓冲、双期水体指数、地形因子计算、专题图交付和三维拾取。每种配置下，每项任务各用新进程运行一个会话。两组都预先注入工作区上下文。逐步指令组指定操作顺序，目标驱动组要求简答，允许调整相互独立的步骤顺序。

| 五项任务合计 | 逐步指令 | 目标驱动 | 变化 |
|---|---:|---:|---:|
| 启动至关闭总耗时 | 590.463 秒 | 299.474 秒 | −49.3% |
| 输入与输出 token 数，含缓存命中 | 1,304,329 | 342,315 | −73.8% |
| API 请求数，含会话内重试 | 59 | 25 | −34 |
| 与成果核对有偏差的摘要字段数 | 2 / 15 | 0 / 15 | −2 |

目标驱动组在模型回合结束后按固定规则生成摘要。加入矢量清洗、静水淹没后，七项任务共核对 **21 个摘要字段，偏差为 0**。其中只有 10 项直接来自收据中的核验事实。模型自由叙述仍需单独复核。耗时不含离线评分与摘要生成，缓存状态和回答长度也有差异。

单独对比可见各项优化的适用范围。处理城市栅格时，懒激活使首个请求的输入从 10,075 降至 6,873 个 token。适宜性分析的复合算子将计算耗时从 1,071 毫秒降至 459 毫秒，但额外的数据检查使总耗时增加了 2.9%。

<a id="verification-status-and-boundaries"></a>

### 几何精度与检测精度

在旋转和非对称填充条件下，仿射变换最大往返误差为 **1.54 × 10⁻¹⁰ 像素**。在源影像上核对 292 个点，回投结果与 GDAL 逆变换的最大差异为 **1.07 × 10⁻⁹ 像素**。这些误差衡量坐标运算精度。

YOLO11n 使用唐山影像训练、开罗影像验证。置信度阈值为 0.35 时，整景 mAP@0.50 从开罗的 0.5622 降至里戈的 **0.0138**。122 栋参考建筑中仅命中 4 栋，误检 16 个，漏检 118 栋。仅按 4 对匹配计算，中心误差的第 95 百分位数为 16.09 像素。跨地区泛化精度不足以支持业务制图。

<a id="repository-layout"></a>

## 6 · 仓库与开发

### 仓库目录

| 路径 | 用途 |
|---|---|
| [`config/`](config/)、[`config/vitest/`](config/vitest/) | TypeScript、打包和静态检查配置，以及各类 Vitest 专项配置 |
| [`docs/project/`](docs/project/) | [安全说明](docs/project/SAFETY.zh.md)、[SDK 基准测试指南](docs/project/BENCHMARK.zh.md)与[品牌规范](docs/project/BRAND_GUIDELINES.zh.md) |
| [`docs/generated/`](docs/generated/) | 自动生成的依赖目录与持久化数据结构 JSON |
| `packages/gis/` | GIS 插件、工作台扩展与共享运行时辅助包 |
| `packages/bundle/gis-*/` | 生成的任务配置和 Cordis 配置 |
| `skills/`、`packages/skill/skill-gis-bundled/` | 作业指南及其加载器 |
| `packages/mcp/` | 连接器策略与 QGIS Desktop 集成 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 智能体运行时、宿主、客户端与启动入口 |
| `deploy/` | Conda、Pixi 和 OCI 运行时规格 |
| `scripts/gis-*/` | 宿主环境诊断、业务包构建与离线核验 |
| `docs/assets/showcase/` | 工作台、启动器与 GeoAI 视图 |

<a id="contribute"></a>

### 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)和[贡献指南](CONTRIBUTING.zh.md)。反馈 GIS 问题时，请附上任务配置、引擎版本、CRS、单位、可分享的小型样例和预期结果，移除密钥与私人路径。

请同步维护中英文文档，遵循[仓库说明](AGENTS.md)，提交改动前运行相关[工作流回归测试](scripts/gis-regression/README.zh.md)。

### 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh-v0.2.2-rc.1`）和 [Cordis](https://github.com/cordiverse/cordis) 构建。感谢上游维护者和各开源地理空间引擎的社区。

<a id="license"></a>

### 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
