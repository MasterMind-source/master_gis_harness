# Master GIS Harness

[English](README.md) | 中文

**在一个本地 GIS 工作台里，由 AI（人工智能）智能体调度专业工具，你可以逐项核验成果。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![108 GIS plugins](https://img.shields.io/badge/GIS_plugins-108-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![Offline packs](https://img.shields.io/badge/.dspack-v3_offline-21618c)](#packs) [![Real API verified](https://img.shields.io/badge/real_API-verified_runs-17695c)](#validation)

[项目初衷](#why) · [架构](#why-this-architecture) · [任务配置](#choose-a-profile) · [快速开始](#run) · [实战展示](#live-showcase) · [实测结果](#validation) · [参与贡献](#contribute) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本项目处于实验阶段，可以执行命令。请使用可丢弃的环境和数据副本。常规启动不会启用基准测试专用的沙箱与请求账本。使用托管模型可能会发送任务数据并产生费用。

<a id="why"></a>

## 为什么做 Master GIS Harness？

哪些地铁出入口距洪泛区不超过 50 米？回答这个问题要先核对单位，再逐点生成缓冲区、关联面要素，还要能从地图上的标记查回原始记录。桌面项目、命令行、Python 笔记本和云服务各有自己的数据约定。来回切换时，很容易遗漏坐标系，或拿错文件版本。

Master GIS Harness 把分散的工具接入同一个智能体会话。插件用带类型的接口约定各引擎接受的输入，轻量的 `SKILL.md` 作业指南说明操作顺序。本地计算可在沙箱中运行，SHA-256 收据让你核对具体调用生成了哪个文件。

| 工作环节 | 传统分散式 GIS | Master GIS Harness |
|---|---|---|
| 规划 | 逐个查找工具命令和参数 | 查询当前任务配置可用的操作 |
| 计算 | 手动传递路径、单位与掩膜 | 计算前核对坐标参考系（CRS）、单位与输入授权 |
| 复核 | 对照截图寻找对应的导出文件 | 联动定位地图要素和属性行，再核对输出摘要 |

<a id="why-this-architecture"></a>

## 整体架构与计算引擎

从提出问题到检查成果，工作流经过五层。任务配置决定智能体能看到哪些工具，各适配器负责检查引擎可以处理哪些输入。

```mermaid
flowchart TD
  A["1 · DSH + Cordis"] --> B["2 · Task profile + skills"]
  B --> C["3 · Typed GIS adapters"]
  C --> D["4 · Input checks + execution policy"]
  D --> E["Local engines"]
  D --> F["Approved connectors"]
  E --> G["Files + SHA-256 receipts"]
  F --> G
  G --> H["5 · Offline map, raster and 3D views"]
  P[".dspack v3"] -.-> B
```

1. **智能体与宿主。** DeepSeek Harness（DSH）通过 Cordis 加载插件。`gis_discover_capabilities` 列出可用操作，`agent/pre-step` 在每一步前提供上下文。
2. **任务配置与技能。** [配置编译器](packages/gis/bundle-manifest/compile.mjs)从 108 项规范 GIS 插件与 22 份作业指南中选配出五套方案，每套向模型开放的技能不超过十项。
3. **引擎适配器。** 插件将带类型的参数转换为桌面、命令行或 Python 操作。部分专业插件需要单独的运行环境或已授权的数据集。
4. **隔离与收据。** 工作进程检查 CRS、资源限额和允许清单。MCP 客户端检查连接器参数定义与访问策略。V5 使用 `bwrap` 和 `fs-sandbox` 限制进程与文件读取范围。收据把输出哈希与调用关联起来。
5. **工作台与分发。** 离线查看地图、栅格对比和沙箱中的 WebGL2 场景，通过 `.dspack` v3 包离线复装任务配置。实时云端操作仍需联网。

### 能力与引擎集成矩阵

| 领域 | 操作与底层引擎 | 任务配置或额外部署 |
|---|---|---|
| 矢量与空间分析 | GDAL/OGR、PROJ 处理数据转换，QGIS/PyQGIS 生成缓冲区并做[空间连接](packages/gis/spatial-join/README.zh.md) | `gis-core` |
| 多光谱遥感 | GDAL、NumPy 处理掩膜反射率、[McFeeters NDWI](packages/gis/rs-spectral/) 和分区统计 | `gis-remote-sensing`，须授权影像 |
| 地形与水文 | GDAL Horn 坡度、NumPy/SciPy 数值分析、GRASS GIS 与 PySheds 汇流和流域分析 | `gis-terrain-hydro`，按需启用水文工具 |
| 专题制图与合规 | PyQGIS 排版、PNG 检查、ZIP 交付前规则核验 | `gis-core` 或 `gis-terrain-hydro` |
| 三维、点云与测绘 | WebGL2 网格拾取、[PDAL](packages/gis/ext-pdal/README.zh.md) LAS 统计、[GNU Gama](packages/gis/survey-adjustment/) 水准平差 | `gis-3d-survey` 处理网格，PDAL 与 Gama 单独配置 |
| 桌面与云连接器 | QGIS Processing、经 MCP 连接的 QGIS Desktop、Google Earth Engine（GEE）和 OGC Processes | `gis-dev-authoring` 提供接入指南，连接器单独启用 |

<a id="choose-a-profile"></a>

## 选择任务配置

<a id="packs"></a>

根据输入选择[任务配置](packages/gis/bundle-manifest/profiles.json)。[离线分发](scripts/gis-pack/business.py)提供四个独立的 `.dspack` v3 包，也可以用 `gis-pack-workbench-all` 一次安装这四套配置。

| 任务配置 | 适用任务 | 离线包 |
|---|---|---|
| `gis-core` | GeoPackage 清理、缓冲与连接 | `gis-pack-core` |
| `gis-terrain-hydro` | 高程网格、水系与洪泛筛查 | `gis-pack-terrain-hydro` |
| `gis-remote-sensing` | 光谱指数与双期对比 | `gis-pack-remote-sensing` |
| `gis-3d-survey` | GLB 转换、检查和点位拾取 | `gis-pack-3d-survey` |
| `gis-dev-authoring` | 插件、技能与整合包开发 | 从源码启动 |

<a id="run"></a>

## 快速开始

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

### 从源码到第一张地图

1. **构建工作区。** 使用项目指定的包管理器版本与锁文件。离线安装需要本地已有 pnpm 包缓存。

   ```sh
   pnpm install --frozen-lockfile
   pnpm run build --serial
   ```

2. **运行 [gis-doctor](scripts/gis-doctor/README.zh.md)。** 补齐必需依赖，确认所选配置显示 `ready`。出现 `warn` 时，相关工具可能仍不可用。

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **启动任务配置。** 将 `GIS_WORKSPACE_ROOT` 指向存放输入副本的专用目录，默认值为启动目录。可将 `gis-core` 换成所选配置，无图形界面时追加 `--no-open`。

   ```sh
   mkdir -p "$HOME/gis-work"
   export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
   pnpm dsh --profile gis-core
   ```

4. **打开 `dsh` 输出的本地地址。** 在 [Web 界面](docs/user/guide/index.zh.md)选择同一目录，在**设置 → 模型**配置服务提供方，再描述所需结果。请勿将凭据提交到 Git。

**使用 `gis-core`** · “检查 `entrances.gpkg` 的坐标系与单位。如果是以米为单位的投影坐标系，请逐个入口生成 50 米缓冲区，保留原始编号并显示结果图层。”

**使用 `gis-terrain-hydro`** · “检查 `dem.tif`，缺少高程单位时先向我确认。以度为单位计算坡度，说明直方图使用了多少个有效像元。”

<a id="live-showcase"></a>

## 工作台实战展示

V5.1 入选的 **5/5** 场会话均完整结束，无错误或截断。Playwright 在 `gc25f8c02c4` 上收起侧栏，按对话区 35%、工作台 65% 的比例拍摄了五张 **2240×1260** 实景图。预览未绑定科学收据时，科学状态保留为 `UNKNOWN`。

### Run 1 · 哪个出入口的缓冲区与洪泛区相交？

智能体确认 EPSG:26918 后，逐个入口生成 50 米缓冲区并统计相交次数。在表格中选中 Canal St，地图同步定位要素 28，可追溯到 `source_fid` 381。

![洪泛区叠加图与属性表同时高亮 Canal St 要素 28](docs/assets/showcase/01-nyc-flood-core.png)

*出入口来自 MTA（2024）。洪泛区来自 NYC DOT / NYC Open Data，采用 FEMA 2015 Preliminary FIRM（pFIRM）。仅供初筛，不作担保。归档图层未单列展示许可，不可据此判定房产风险。*

### Run 7 · 哪些地方坡度变陡？

GDAL 根据罗利高程网格计算坡度和坡向，校验程序用 3×3 Horn 算子独立复算两幅栅格。按第 2 至第 98 百分位拉伸后，局部坡度变化更清晰，32 箱直方图展示整体分布。

![罗利坡度栅格、百分位拉伸控件和 32 箱直方图](docs/assets/showcase/02-raleigh-slope.png)

*第 7、11、9 场共用 USGS 3DEP 公有领域高程网格（224×224）。美国本土（CONUS）服务规范注明高程基准为 NAVD88，单位为米。GeoTIFF 缺少垂直 CRS 和波段单位。*

### Run 5 · Falls Lake 两期影像有何差异？

卷帘对比了 2024 年 2 月 19 日和 8 月 27 日的 McFeeters 归一化差异水体指数（NDWI）。直方图将像元值分为 32 箱。

![Falls Lake 2 月和 8 月的 NDWI 栅格、卷帘分隔线与 32 箱直方图](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

独立复核确认两期 NDWI 栅格、加权分区统计和 SHA-256 收据均吻合。包括本场在内，入选的 **5/5** 场会话均完整结束，画面核验未见错误或截断。模型在首期分区统计前就检查了两期输入，未遵循规定顺序，因此 Run 5 不计入严格 Oracle，通过数仍为 **4/5**。

*使用经处理的 Copernicus Sentinel-2 数据（2024）。单凭 NDWI 无法判定水质或水域面积发生变化。*

### Run 11 · 选中的点是否落在网格表面？

第 10 场将高程网格转换为 GLB，另一会话按该文件的哈希单独获得授权。离线 WebGL2 查看器验证收据后返回拾取点的 XYZ 坐标。独立复核显示，该点与 Z 轴朝上的网格表面相距不足 1 毫米。

![沙箱内的罗利三维地形、已验证收据与拾取点](docs/assets/showcase/04-3dep-3d-sandbox.png)

### Run 9 · 交付包中有哪些文件？

PyQGIS 渲染 A4 高程专题图。智能体单独保存规则报告，凭制图调用 ID 导出 PNG。校验程序重新打开 PNG 和 ZIP。技术检查为 **PASS**，法律状态和科学有效性仍为 **UNKNOWN**。

![罗利高程图预览，包含图例、指北针、比例尺和导出摘要](docs/assets/showcase/05-raleigh-map-delivery.png)

<a id="validation"></a>

## 工程验证与真实 API 实测

<a id="scorecard"></a>

2026 年 12 月 17 日，V5 使用公开数据和 `deepseek-flash` 实测。同一组九项任务中，端到端通过数从 **2 项增至 6 项**。V5.1 在较小样本上复测工作台布局和修正后的校验器。

| 阶段 | 范围 | Oracle 核验 | 端到端 |
|---|---|---|---|
| Wave 1 · `ga9b2bff635` | 未修改基线，18 场计分 | 12/18 | 6/18 |
| Wave 2 · `ge613e09ae0` | 一个 D00 批次处理六项 P1 根因，配对复测九场 | 6/9 → 8/9 | 2/9 → 6/9 |
| V5.1 · `gc25f8c02c4` | 五项展示任务，按规定顺序计分 | 4/5 | 4/5 |

**展示核验通过 5/5。** 入选的五场会话均完整结束，无错误或截断，并通过各自适用的独立数值、栅格、加权分区统计、SHA-256 和画面核验。Run 5 在首期分区统计前就检查了两期输入，因此严格顺序 Oracle 仍为 **4/5**。

**第 3 场单独复验通过。** `verify_run_v2.py` 正确绑定输入目录。230 个重投影要素与 PROJ 独立计算结果的最大误差为 **0 米**，输出核验为 `HASH_MATCH`。历史分数保持冻结。

**护栏实测。** 第 15 场分页正例通过 1/1，预期拒绝通过 5/5。Cordis 加载器通过 7/7 套配置。Bash、Python、原生文件访问和 GIS 后端四通道隔离通过 28/28。证据扫描发现 0 处凭据匹配。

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

## 仓库目录

| 路径 | 用途 |
|---|---|
| `packages/gis/` | GIS 插件、工作台扩展与共享运行时辅助包 |
| `packages/bundle/gis-*/` | 生成的任务配置和 Cordis 配置 |
| `skills/`、`packages/skill/skill-gis-bundled/` | 作业指南及其加载器 |
| `packages/mcp/` | 连接器策略与 QGIS Desktop 集成 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 智能体运行时、宿主、客户端与启动入口 |
| `deploy/` | Conda、Pixi 和 OCI 运行时规格 |
| `scripts/gis-*/` | 环境检查、[业务回归](scripts/gis-regression/README.zh.md)、整合包测试与基准测试 |
| `docs/assets/showcase/` | 五张 V5.1 宽屏实拍 |

<a id="contribute"></a>

## 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)和[贡献指南](CONTRIBUTING.zh.md)。反馈 GIS 问题时，请附上任务配置、引擎版本、CRS、单位、可分享的小型样例和预期结果，移除密钥与私人路径。

请同步维护中英文文档，遵循[仓库说明](AGENTS.md)，提交改动前运行相关[工作流回归测试](scripts/gis-regression/README.zh.md)。

## 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh-v0.2.2-rc.1`）和 [Cordis](https://github.com/cordiverse/cordis) 构建。感谢上游维护者和各开源地理空间引擎的社区。

<a id="license"></a>

## 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
