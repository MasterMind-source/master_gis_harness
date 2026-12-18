# Master GIS Harness

**智能体编排 GIS 分析，用户离线复核，交付成果可追溯。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![108 GIS plugins](https://img.shields.io/badge/GIS_plugins-108-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![Offline packs](https://img.shields.io/badge/.dspack-v3_offline-21618c)](#packs) [![Real API verified](https://img.shields.io/badge/real_API-verified_runs-17695c)](#validation)

[English](README.md) | 中文

[概述](#why) · [架构](#why-this-architecture) · [分业务打包](#packs) · [任务配置](#choose-a-profile) · [快速开始](#run) · [实战展示](#live-showcase) · [实测验证](#validation) · [仓库目录](#repository-layout) · [参与贡献](#contribute) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本项目处于实验阶段，可以执行命令。请使用可丢弃的环境和数据副本。常规启动不会启用基准测试专用的沙箱与请求账本。使用托管模型可能会发送任务数据并产生费用。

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

GIS 配置从四层精简 DSH。共享依赖仍可包含开发工具。运行时禁用 PTC 和通用 shell 派发。模型只看到选定的工具。Web 文件树可将 Shapefile 伴生文件分组、按需展开 GeoPackage 图层，也可切回原始文件列表。

### 2.2 · 分层插件体系

按职责可以把 **108 项规范 GIS 插件**归为以下四层。分层说明 [GIS 模块](packages/gis/)之间如何协作，一套任务配置可以跨层选用插件。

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

一次挂载全部 108 项插件，会让大量相似的工具说明挤占模型上下文。模型可能在任务中途选错工具，或混用不同接口的参数，生成不存在的字段。项目内置 22 份 `SKILL.md` 作业指南，每套配置向模型开放 **至多 10 份**。

1. **发现能力。** 只读工具 [`gis_discover_capabilities`](packages/gis/agent-tool-discovery/) 区分当前可调用的工具与候选能力，报告后端就绪状态。查询不会增加权限。
2. **规划步骤。** 技能给出操作与复核顺序。[上下文桥接插件](packages/preset/gis-context-bridge/)在 `agent/pre-step` 阶段按容量限制注入已授权数据的摘要，包括 CRS 和空间范围。
3. **执行与恢复。** 工具按类型定义校验参数，智能体依据确定的错误码判断能否修正请求。例如，分页超限可以缩小每页条数，CRS 未知时则暂停依赖该信息的计算。

`agent-loop` 对 `MALFORMED_TOOL_ARGS_JSON` 和 `UNKNOWN_OR_INACTIVE_TOOL` 两类错误合计最多重试两次。遇到 `max-tokens` 时本轮结束，用户须显式开启新一轮才能重新生成调用。原截断记录保留，智能体不会续写残缺的 JSON。流式和消息用量按 `requestId` 合并，每个请求只计费一次。

<a id="packs"></a>

### 2.4 · 任务配置编译与离线分业务打包

[`profiles.json`](packages/gis/bundle-manifest/profiles.json) 统一声明五套配置的工具、可选插件与技能清单。[`compile.mjs`](packages/gis/bundle-manifest/compile.mjs) 在 `packages/bundle/gis-*/` 下生成 `bundle.json` 与 `cordis.patch.yml`，打包程序也从同一份定义读取配置。

| 启用方式 | 操作者需要提供什么 |
|---|---|
| `A` · 原厂默认 | 选择内置配置和工作区，备齐本地依赖即可使用默认工具。 |
| `A*` · 条件授权 | 指定获准的光谱数据，或按 SHA-256 授权查看单个 GLB。文件内容改变后摘要随之改变，需要重新授权。 |
| `B` · 按需扩展 | 显式增配专业能力及其运行环境，例如第 10 场启用的 `surfaces` 扩展。 |

[`business.py`](scripts/gis-pack/business.py) 生成四个独立的 **`.dspack` v3** 业务包和一个 `gis-pack-workbench-all` 合集。五个包均在 `bwrap --unshare-net` 断网、缓存与 `DSH_HOME` 为空的条件下通过复装验证。合集安装四套配置，运行时仍按任务选择其中一套。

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

<a id="choose-a-profile"></a>

## 3 · 任务配置与快速开始

| 任务配置 | 典型任务 | 模型可见技能数 | 独立 `.dspack` v3 业务包 |
|---|---|---:|---|
| `gis-core` | GeoPackage 清洗、缓冲与空间连接 | 8 | `gis-pack-core` |
| `gis-terrain-hydro` | 地形剖面、汇流与淹没筛查 | 8 | `gis-pack-terrain-hydro` |
| `gis-remote-sensing` | 光谱指数与双期对比 | 10 | `gis-pack-remote-sensing` |
| `gis-3d-survey` | GLB 转换、检查与点位拾取 | 7 | `gis-pack-3d-survey` |
| `gis-dev-authoring` | 插件、技能与业务包开发 | 6 | 仅源码启动，合集不含此配置 |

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

V5.1 入选的 **5/5** 场会话均完整结束，无错误或截断。Playwright 在 `gc25f8c02c4` 上收起侧栏，按对话区 35%、工作台 65% 的比例拍摄了五张 **2240×1260**（16:9） 实景图。预览未绑定科学收据时，科学状态保留为 `UNKNOWN`。

### Run 1 · 纽约出入口缓冲区与洪泛区叠加

智能体确认 EPSG:26918 后，逐个入口生成 50 米缓冲区并统计相交次数。在表格中选中 Canal St，地图同步定位要素 28，可追溯到 `source_fid` 381。

![洪泛区叠加图与属性表同时高亮 Canal St 要素 28](docs/assets/showcase/01-nyc-flood-core.png)

*出入口来自 MTA（2024）。洪泛区来自 NYC DOT / NYC Open Data，采用 FEMA 2015 Preliminary FIRM（pFIRM）。仅供初筛，不作担保。归档图层未单列展示许可，不可据此判定房产风险。*

### Run 7 · 罗利坡度与坡向

GDAL 根据罗利高程网格计算坡度和坡向，校验程序用 3×3 Horn 算子独立复算两幅栅格。按第 2 至第 98 百分位拉伸后，局部坡度变化更清晰，32 箱直方图展示整体分布。

![罗利坡度栅格、百分位拉伸控件和 32 箱直方图](docs/assets/showcase/02-raleigh-slope.png)

*第 7、11、9 场共用 USGS 3DEP 公有领域高程网格（224×224）。美国本土（CONUS）服务规范注明高程基准为 NAVD88，单位为米。GeoTIFF 缺少垂直 CRS 和波段单位。*

### Run 5 · Falls Lake 双期 NDWI 卷帘对比

卷帘对比了 2024 年 2 月 19 日和 8 月 27 日的 McFeeters 归一化差异水体指数（NDWI）。直方图将像元值分为 32 箱。

![Falls Lake 2 月和 8 月的 NDWI 栅格、卷帘分隔线与 32 箱直方图](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

两期 NDWI 栅格、加权分区统计、SHA-256 收据和卷帘画面均通过独立复核。模型在计算首期分区统计前就检查了两期输入，因此 Run 5 计入五张完整实拍，未通过严格顺序 Oracle。

*使用经处理的 Copernicus Sentinel-2 数据（2024）。单凭 NDWI 无法判定水质或水域面积发生变化。*

### Run 11 · 离线三维网格拾取

第 10 场将高程网格转换为 GLB，另一会话按该文件的哈希单独获得授权。离线 WebGL2 查看器验证收据后返回拾取点的 XYZ 坐标。独立复核显示，该点与 Z 轴朝上的网格表面相距不足 1 毫米。

![沙箱内的罗利三维地形、已验证收据与拾取点](docs/assets/showcase/04-3dep-3d-sandbox.png)

### Run 9 · 专题制图与 ZIP 交付核验

PyQGIS 渲染 A4 高程专题图。智能体单独保存规则报告，凭制图调用 ID 导出 PNG。校验程序重新打开 PNG 和 ZIP。技术检查为 **PASS**，法律状态和科学有效性仍为 **UNKNOWN**。

![罗利高程图预览，包含图例、指北针、比例尺和导出摘要](docs/assets/showcase/05-raleigh-map-delivery.png)

<a id="validation"></a>

## 5 · 工程验证与真实 API 实测

<a id="scorecard"></a>

### V6 验证范围

| 版本 | 实机任务 | 核验结果 |
|---|---|---|
| V6.1 | 矢量、地形水文、遥感和三维 | 第 1、5、7、9、11 场首跑通过 **4/5**，重跑第 1 场后通过 **5/5**。完整 18 场认证单列。本机隔离检查通过 **28/28**。 |
| V6.2 | 点选、内联地图复核、混合 ZIP 和批跑值守 | 最终修订复验通过 **4/4**。 |
| V6.3 | 对话式开发、PDAL 2.9.3 点云过滤与米制 DSM、M3 PySheds 0.5 D8 流向与流域、QGIS 3.44.12 `native:centroids` | 使用 `deepseek-flash`，独立读回通过 **4/4**，指定指标通过 **4/4**。M3 挂载重试一次。 |

模型另有两处说明错误。数字表面模型的范围为 **370 × 530 米**。3,319 个可能受截断影响的像元中，892 个在网格边缘，2,427 个在内部。上游像元接触网格边缘或 NoData 边界也会触发标记。

**GeoAI 训练仍为 BLOCKED。** 已冻结的 `Image → YOLO` 接口涵盖影像输入、先空间分区再切片、数据集组装、训练与优化、地理空间去重与重投影五个阶段，含五份 Schema 和 33 项负测。宿主已识别 RTX 4060，且 `cuInit(0)` 成功。训练仍需取得公开目标检测数据集授权、批准 GPU 工作进程并完成 D14 名录全链同步。CPU 运行结果不能作为 GPU 验证证据。

**V6 延期项** · 自研插件 RPC、安装市场、六套新虚拟环境、`gama-local`、PostGIS Server、STAC 与 OSM 检索、MCP 写操作、未获准的云连接器和 GeoAI 训练。

### 历史基准

V5 于 2026 年 12 月 17 日使用公开数据和 `deepseek-flash` 实测。Wave 2 对同一组九项任务做修复前后对照。V5.1 分开报告画面质量与 Oracle 成绩，后者同时检查结果和规定步骤。

| 验证项 | 范围 | 结果 |
|---|---|---|
| Wave 1 · `ga9b2bff635` | 18 项基线任务 | Oracle **12/18** · 端到端 **6/18** |
| Wave 2 · `ge613e09ae0` | 9 项配对任务 | Oracle **6/9 → 8/9** · 端到端 **2/9 → 6/9** |
| V5.1 · `gc25f8c02c4` | 5 场工作台会话 | 画面无错误或截断 **5/5** · 严格顺序 Oracle **4/5** · 端到端 **4/5** |
| Run 3 · `verify_run_v2.py` | 修正输入目录绑定后独立复核 230 个重投影要素 | 相对 PROJ 最大误差 **0 m** · `HASH_MATCH` · 历史分数保持不变 |
| Run 15 · 护栏 | 正常分页与预期拒绝 | 分别通过 **1/1** 和 **5/5** |
| Cordis 加载器 | 任务与扩展配置 | 成功加载 **7/7** |
| 隔离 | Bash、Python、原生文件访问与 GIS 后端 | 通过 **28/28** |
| 证据扫描 | 归档测试证据 | 凭据匹配 **0** 处 |

<details>
<summary>计分口径、修复范围与重试记录</summary>

Oracle 核对文件、数值、规定步骤或预期拒绝。端到端通过还要求回答完整正确，并通过适用的收据与界面检查。人工或自动操作查看器不计入模型成绩。五项拒绝覆盖无效分页、超限网格、缺少 CRS、截断 PNG 和沙箱外读取。

**Wave 1 · 17+1-3-5-0** 包括 17 场原厂配置（14 场 `A`、3 场按声明授权的 `A*`）、1 场扩展（第 10 场增加 `surfaces`）、3 组公开数据、5 张实拍和零合成业务输入。18 场计分中 17 场调用了 API，第 11 场注册失败。第 15 场使用两个会话，仅计一场。第 2、17 场重启未计入基线成绩。

**Wave 2** 处理空间连接交付、重投影收据、插值误差报告、网格朝向、查看器激活和静态预览问题。五项通过针对性检查。第 1、2、3、5、7、9、10、11、14 场中，首次付费尝试有七场通过 Oracle，第 1 场恢复后归档通过数增至八场。第 1、5 场回答不完整。两轮第 3 场均因输入查找问题受阻。

**V5.1** 使用中文业务提示词和 32,768 个 token 的输出上限。第 9 场因两次技能查找出错而重拍。第 5 场选用完成双期分析的会话截图。其他尝试曾出现中断和收据路径不符，直接写入重试在检查 8 月影像前因 `MALFORMED_RESPONSE` 结束。

</details>

<details>
<summary>三次重复测试的波动与请求对账</summary>

第 16–18 场在独立空工作区重复纽约任务。归档样本含第 17 场重启，从代理启动到关闭分别耗时 **209.21、366.61、158.44 秒**（均值 244.75 秒，样本标准差 108.54 秒，极差 208.18 秒）。首次请求的上游 SSE 首事件分别用时 372、410、621 毫秒，事件可能早于正文。仅采样 CLI 进程的常驻内存（RSS），每 5 秒及启停时采样，峰值为 361,300–365,056 KiB。服务端缓存不受控，三次观测仅作描述。

| 阶段 | 账户余额（元） | 有用量记录的请求 | 按峰值费率估算（元） |
|---|---:|---:|---:|
| V5 Waves 1–2 | 83.93 → 81.27 | 515/519 | 5.608123 |
| V5.1 首批采集 | 81.09 → 80.85 | 93/94 | 0.621570 |
| V5.1 第 5 场收据路径不符 | 80.78 → 80.78 | 32/32 | 0.189316 |
| V5.1 第 5 场直接写入重试 | 80.69 → 80.69 | 5/5 | 0.020306 |

余额为账户级快照，精确到分，估算仅覆盖已结算请求。V5 四笔预留（6.304296 元）和 V5.1 一笔中断预留（1.100032 元）缺少用量。表中第 5 场两次重试的会话标题请求，代理都比观察器多计了 128 个输入 token。无法据此单独确定实付费用。

</details>

<a id="verification-status-and-boundaries"></a>

<details>
<summary>展开查看十个维度的验证范围与限制</summary>

| 维度 | 已有证据 | 适用限制 |
|---|---|---|
| 1. 安装与构建 | Fedora 43 x86_64 在预装依赖、已有包缓存和空家目录下完成 Web 冒烟测试 | V4 冒烟测试限定了冻结安装范围，跳过 Desktop。该修订的全工作区安装遇到锁文件冲突。 |
| 2. 插件与工作流 | E1–E5 覆盖洪泛筛查、地形、NDVI、GLB、QGIS 3.44.12 和 Playwright | 实测样本未覆盖全部 108 项插件。V5 抽测了插值和离线三维，未覆盖完整路网或服务流程。 |
| 3. 技能与整合包 | 静态检查 22/22，技能离线加载通过，5 个包在空缓存、空 `DSH_HOME` 和 `bwrap --unshare-net` 下完成复装 | 成对技能盲评需要模型服务。 |
| 4. 跨插件数据 | D01–D07 独立检查通过 51/51，D01、D04、D05、D06 通过本地运行验证 | D03 需要调用方执行连接。D02、D07 因缺少离线 wheel 仅部分验证。 |
| 5. R05 精度 | 配准、Sentinel-2 解码与 NDVI、D8、RINEX 文件头与时间、合成 LAS 滤波为 `PARTIAL_SCOPE_PASS` | 未覆盖大气反演和完整 GNSS 解算。 |
| 6. 云连接器 | Earth Engine 和 OGC Processes 已做离线打包与检查 | 暂缓真实云账号联调。 |
| 7. GPU 后端 | RTX 4060 8 GB 显存限制及拒绝与清理测试 9/9 | COLMAP、ODM、遥感 GeoAI 仍需准入的 CUDA 产物和真机数值与显存测试。 |
| 8. 平台 | Linux 静态清单列出原生 106 项、仅远端 2 项 | macOS 和 Windows 各有原生 12 项、容器或远端 96 项。两者均仅做静态审计。 |
| 9. 分发 | 分别核验上游 DSH 的 3 个纯宿主包、GIS 分支的 5 个整合包，以及 `.dspack` v3 / manifest v5 的本地往返与迁移 | 外置 HDSL / PackForge 命令行工具集成仍待验证。 |
| 10. 科学复核 | 缺少证据时状态为 `UNKNOWN` | 测绘与遥感决策仍需外业控制和专业复核。 |

</details>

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
| `scripts/gis-*/` | 环境检查、[业务回归](scripts/gis-regression/README.zh.md)、整合包测试与基准测试 |
| `docs/assets/showcase/` | 五张 V5.1 宽屏实拍 |

<a id="contribute"></a>

### 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)和[贡献指南](CONTRIBUTING.zh.md)。反馈 GIS 问题时，请附上任务配置、引擎版本、CRS、单位、可分享的小型样例和预期结果，移除密钥与私人路径。

请同步维护中英文文档，遵循[仓库说明](AGENTS.md)，提交改动前运行相关[工作流回归测试](scripts/gis-regression/README.zh.md)。

### 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh-v0.2.2-rc.1`）和 [Cordis](https://github.com/cordiverse/cordis) 构建。感谢上游维护者和各开源地理空间引擎的社区。

<a id="license"></a>

### 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
