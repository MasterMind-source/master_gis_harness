# Master GIS Harness

**开源 AI 智能体地理空间工程工作台：多引擎空间编排、跨平台沙箱隔离、离线交互复核与可追溯交付。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![109 GIS plugins](https://img.shields.io/badge/GIS_plugins-109-21618c)](#plugin-architecture) [![107 local verified](https://img.shields.io/badge/local_plugins-107-21618c)](#packs) [![18 offline packs](https://img.shields.io/badge/offline_packs-18-21618c)](#packs)

[English](README.md) | 中文

[产品概述](#overview) · [系统架构](#architecture) · [均衡业务包](#packs) · [快速开始](#run) · [实战展示](#live-showcase) · [实测与边界](#validation) · [仓库目录](#repository-layout) · [许可证](#license)

> **[安全说明](docs/project/SAFETY.zh.md)** · 本软件可执行空间工具与本地命令。请始终在可丢弃的数据副本上操作，启动前检查沙箱隔离与费用策略，并严禁将 API 凭据提交到 Git 或挂载进计算容器。托管模型会接收任务提示词并产生提供方费用。

<a id="overview"></a>

## 1 · 产品概述

Master GIS Harness 是基于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 和 [Cordis](https://github.com/cordiverse/cordis) 深度 GIS 化构建的开源 AI 智能体地理空间工程工作台。仓库已移除非 GIS 的浏览器自动化、办公套件、LSP、SSH 与通用预设模块，使整个宿主专注服务于空间计算与分析工作流。

1. **多引擎空间计算融合。** 通过类型化工具契约统一对接 GDAL/OGR、PROJ、QGIS/PyQGIS、GRASS GIS、SAGA GIS、WhiteboxTools、Orfeo ToolBox、PDAL、PySheds、GNU Gama、RTKLIB、COLMAP、OpenDroneMap 与本地 PostGIS。
2. **低往返、确定性的智能体编排。** 结合工作区上下文预注入、两级按需懒激活、高频复合空间算子与 `gis.receipt.v2` 确定性事实卡片，大幅减少模型多轮探索开销，消除已核验指标的数值口算偏差。
3. **跨平台沙箱隔离与可核验交付。** 统一沙箱执行层支持 Linux 原生 `bwrap` 与无网 OCI 容器（`--network=none`），采用不可变输入快照与原子发布机制；每份产物均与生产调用及 SHA-256 摘要绑定，支持离线交互复核与混合 ZIP 交付。
4. **桌面与命令行启动器。** 轻量级 Tauri v2 桌面壳与无头 CLI 核心协同管理隔离实例、Ed25519 签名业务包组合、宿主机环境体检（`gis-doctor`）、本地密钥隔离与共享用量账本。

<a id="architecture"></a>

## 2 · 系统架构与核心能力

### 2.1 · 五层 GIS 优先架构

```mermaid
flowchart TD
  A["1 · Desktop / CLI Launcher & Host Proxy"] -->|Isolated instance| B["2 · Agent Loop, Context Bridge & Lazy Activation"]
  B -->|Admitted tools| C["3 · 109 Canonical GIS Plugins & Engine Adapters"]
  C -->|Typed call| D["4 · Unified Sandbox Runner (bwrap / OCI) & Receipts v2"]
  D -->|Verified artifacts & hashes| E["5 · Offline 2D / 3D / Training Workbench & ZIP Delivery"]
  E -.->|Click-back selection| B
```

| 层次 | 核心职责 |
|---|---|
| 1 · 启动器与宿主代理 | 管理相互隔离的本地实例、核验签名 `.dspack` 业务包、运行 `gis-doctor` 体检，将模型密钥留在可信宿主，并通过宿主独占 SQLite WAL 账本统一记录用量。 |
| 2 · 编排与技能体系 | 首轮前按容量上限预注入授权文件、CRS、空间范围与已选业务包，并依托内置 GIS `SKILL.md` 作业指南按需通过 `gis_set_active_tools` 动态激活延迟工具。 |
| 3 · 插件与引擎适配层 | [GIS 目录](packages/gis/plugin-catalog/)登记 **109 项规范插件与 124 个工具定义**（107 项本地插件 + 2 项暂缓云端连接器），将类型化参数映射到底层专业引擎与统一错误分类。 |
| 4 · 隔离与可核验收据 | [统一沙箱执行层](packages/gis/sandbox-runner/)提供 Linux 原生 `bwrap` 与无网 OCI 容器隔离、不可变输入快照、缺失 CRS/单位即停护栏及确定性 `gis.receipt.v2`（`verifiedFacts` + SHA-256）。 |
| 5 · 离线工作台与交付 | [只读工作台](packages/gis/data-preview/)支持二维矢量/栅格地图、栅格卷帘（Swipe）、沙箱化 WebGL2 三维模型、联动属性表与训练曲线监控，支持点选要素回传改图与混合 ZIP 交付。 |

Web 文件树原生支持 Shapefile 伴生文件自动分组与 GeoPackage 分层按需展开；业务整合包默认禁用通用 Shell 与 PTC 派发。

<a id="plugin-architecture"></a>

### 2.2 · 插件目录与全领域覆盖

全部 **107 项本地插件**划分为公共共享底层、**7 大均衡核心领域**与 **3 大专业扩展**（Google Earth Engine 与 OGC Processes 两项云端能力当前暂缓接入）：

| 业务分组 | 覆盖能力与底层引擎 | 本地插件数 |
|---|---|---:|
| **共享底层基础** | 工作区发现与分页、元数据索引、只读预览、产物血缘与 SHA-256 摘要、混合 ZIP 交付、跨会话续作、作业管理、目录与按需激活、上下文/规划/发现、坐标变换、格式交换、属性清洗、GDAL/OGR | 17 |
| **核心 1 · 矢量与本地空间库** | 几何处理、空间叠加、空间连接、拓扑检查、表格快捷入图、本地 GeoPackage/SQLite 与本地 PostGIS（私有 Unix 套接字隔离） | 6 |
| **核心 2 · 规范制图与可视化** | 专题地图排版、符号资产、规范合规检查、统计专题图、批量分幅图册与单文件离线交互 HTML 地图导出 | 4 |
| **核心 3 · 栅格、地形与水文** | 栅格检查、代数运算、重分类、网格处理、波段与分区统计、地形因子/剖面/通视、多准则适宜性评价（MCDA）、静水淹没、汇流方向与流域提取（GDAL、GRASS、PySheds） | 11 |
| **核心 4 · 空间统计、时空与路网** | 空间插值（IDW）、空间自相关与热点（`esda`/`libpysal`）、OLS 空间回归（`statsmodels`）、时间查询、NetCDF 时空立方体（`xarray`）、轨迹分析及路网构建/路径/可达性（NetworkX、PyQGIS） | 9 |
| **核心 5 · 全模态遥感** | 辐射定标、几何校正、质量掩膜、光谱与空间特征、分类、检测、分割、双期变化、时序分析、高光谱、激光雷达、SAR、热红外，以及按意图懒激活的 **15 个行业应用专题** | 30 |
| **核心 6 · 三维与点云** | LAS/LAZ 读写、点云滤波、表面与 DSM 生成（PDAL）、三维几何分析（SFCGAL）、GLB 转换（Assimp）、网格清理、场景组织、3D Tiles、数字孪生状态投影及沙箱化 WebGL2 视图 | 11 |
| **核心 7 · 大地测量与测绘** | 大地参考基准格网（GEOID18）、GNSS 观测解析（GeoRinex）、控制网平差（GNU Gama）、工程测设计算与 RTKLIB 定位 | 5 |
| **扩展 1 · 开源专业桌面引擎** | QGIS Processing、GRASS GIS、SAGA GIS（独立 Debian OCI 镜像）、WhiteboxTools 与 Orfeo ToolBox 适配器 | 5 |
| **扩展 2 · 摄影测量** | 相机 EXIF 解析、影像质检、连接点解算、MVS 准备、正射影像镶嵌、COLMAP 与 OpenDroneMap 适配器 | 7 |
| **扩展 3 · GeoAI 实验室与开发** | 自由编排的 [GeoAI 实验室](packages/gis/geoai-lab/README.zh.md)（`gis_geoai_kit` 空间分块、旋转仿射切片与回投、有界训练监控）与沙箱化插件自建工具（`gis_author_trial`） | 2 |

### 2.3 · 编排提效、确定性事实与交互闭环

- **上下文预注入与两级懒激活。** 首轮请求前，[上下文桥接插件](packages/preset/gis-context-bridge/)按预算注入授权文件清单、CRS、范围与已选业务包；面对 15 个遥感行业专题等大型能力域时，通过 `gis_set_active_tools` 按需开放对应工具并在清空时撤销。
- **确定性事实交付卡（`gis.receipt.v2`）。** 工具在写盘读回后由确定性程序计算面积、计数、覆盖范围、残差与闭合差并写入 `verifiedFacts`，工作台直接按固定规则渲染交付卡，避免自由叙述出现算术偏差。
- **点选回传改图与三维沙箱。** 右栏选中要素后，服务端签发绑定调用者、会话、工作区版本、文件 SHA-256、选择内容与 CRS 的一次性防重放凭证（nonce），直接附着到对话实现增量改图；WebGL2 三维查看器运行在 `sandbox="allow-scripts"` 且 `connect-src 'none'` 的隔离 iframe 中，并对拾取事件做会话挑战核验。
- **持久化批处理与跨天续作。** 已验证的会话可冻结为 `workflow.v1.json`，在宿主单租约 SQLite WAL 队列中后台运行（关闭浏览器仍继续）。异常值守仅向模型传递错误码、数值和不透明 ID（单件至多 1 次、整批至多 5 次），缺失 CRS 的输入直接隔离。
- **自由 GeoAI 实验室与有界训练监控。** [`gis-geoai-lab`](packages/gis/geoai-lab/README.zh.md) 在离线 CPU 沙箱中执行逐次批准的自由 Python 脚本，配套 `gis_geoai_kit` 完成切片前空间防泄漏分块、旋转仿射回投和逐类多边形 IoU NMS。在 RTX 4060 上，仅获准训练器可使用隔离 GPU 进程，以 `APPROVED_TRAINER_SOFT_BUDGET`（分配器限额 + 外部 NVML 监测 + cgroup 内存/交换硬限，无硬件 MIG 分区）控制显存。独立 CPU 评测容器仅加载静态 ONNX 图或 `safetensors` 纯张量权重，拒绝 `pickle` 与任意代码反序列化。[训练监控](packages/schedule/schedule/README.zh.md)优先用确定性规则处置硬故障，将只读 AI 调参建议严格限定在每任务至多 5 次。

<a id="packs"></a>

### 2.4 · 均衡业务包与离线签名分发

[均衡分业务包体系](packages/gis/bundle-manifest/packs/)共编译 **18 份离线 `.dspack` 归档**（格式 v3、清单 v5、`gis-composition`）：

- **11 份归属互斥的插件包**：1 份共享基础包 + 7 份核心领域包 + 3 份专业扩展包，完整覆盖全部 **107 项本地插件**、无重复归属。
- **1 份旗舰元包（`gis-pack-workbench-all`）**：一键组合全部核心领域，同时显式排除 `gis-pack-geoai-dev`（自由代码执行始终需要显式勾选并逐次授权）。
- **6 份场景微预设**：面向地块制图、流域与洪涝初筛、变化检测、可达性分析、测量建模与航测重建的轻量组合。

启动器在组合实例前使用独立固定的 Ed25519 公钥核验 SHA-256 索引签名。独立的[任务清单](scripts/gis-pack/tasks/)（`node scripts/gis-pack/tasks.mjs`）可在已装配置之上描述可复用的多步作业流。

在已运行的本地覆盖范围中，80 项插件覆盖其主要算法或服务主路径，26 项插件覆盖限定适配、准备或质检契约，GeoAI 实验室则单独评估如下。运行覆盖说明已验证的操作范围，具体科学精度始终取决于输入数据与任务场景。

<a id="run"></a>

## 3 · 快速开始

### 3.1 · 跨平台桌面与命令行启动器（GIS Launcher）

[Tauri v2 桌面启动器](apps/gis-launcher-desktop/README.zh.md)与[命令行核心](packages/gis/launcher-core/README.zh.md)共用同一本地宿主内核：

- **Linux（x86_64）**：同时支持原生 `bwrap`（`L1_BWRAP`）与 Docker/Podman OCI（`L1_OCI`）双运行模式。
- **Windows 10/11（x64）**：基于 Edge WebView2、Windows 凭据管理器/DPAPI 与采用 Linux 后端的 Docker/Podman OCI 容器运行（桌面应用与凭据存储已在 Windows 10 实机通过；完整 OCI 工作流在适配部署上通过，正式大范围分发前建议在原样发行包上复测完整端到端流程）。
- **macOS（arm64/x64）**：已完成跨平台编译检查与单元测试，尚未开展 macOS 真机桌面与钥匙串实测。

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

## 4 · 离线工作台实战展示

以下截图均采集自真实 `deepseek-flash` 会话与本地空间数据，点击可查看原始分辨率。预览标记 `UNKNOWN` 表示该文件尚未绑定科学核验收据。

### 下曼哈顿矢量空间关联

230 个 MTA 地铁入口中，19 个原始点位落入初步划定的洪泛面（可与下方 Windows 示例的 50 米缓冲区结果对照）。样例采用 NYC DOT / NYC Open Data 与 FEMA 初步洪泛图，仅作初筛演示。

![洪泛面上的入口点位与联动属性表](docs/assets/showcase/01-vector-join.png)

### 点选高程带回传增量改图

在罗利样区地图中点选 90–100 米高程带并回传对话，智能体将对应 12,195 个像元突出为玫红色，同时保留初版地图不变。

![改色后的罗利分层设色图](docs/assets/showcase/02-map-selection.png)

### 双水位静水淹没卷帘对比

在 USGS 3DEP 高程栅格上，水位由 90 米升至 95 米使连通积水增加 62.18 公顷。两档湿区均触及边界且垂直基准未核实，仅作初筛对比。

![两幅水深栅格之间的卷帘分隔线与直方图](docs/assets/showcase/03-flood-swipe.png)

<details>
<summary>展开遥感懒激活、三维 WebGL2、GeoAI 监控、桌面启动器与 Windows 10 实机示例</summary>

### 按需懒激活植被掩膜工具

按需激活植被专题工具后，在 Landsat 8 影像的 65,534 个有效像元中识别出 41,956 个 NDVI ≥ 0.5 的植被候选像元。

![植被掩膜与原始指数对照](docs/assets/showcase/04-vegetation-mask.png)

### 离线沙箱 WebGL2 三维地形拾取

在 `connect-src 'none'` 的离线 WebGL2 沙箱视图中旋转罗利地形网格（50,176 顶点、99,458 三角面）并拾取地表三维坐标。

![地形网格与 WebGL2 拾取信息](docs/assets/showcase/05-terrain-webgl2.png)

### RTX 4060 训练过程有界监控

监控面板记录 40 轮训练中的 4 次只读 AI 建议；第 21 轮获得最佳切片验证分，投产前仍需独立整景评测。

![训练损失、验证得分与受限的 AI 建议](docs/assets/showcase/06-training-monitor.png)

### 建筑检测框地理回投核对

在留出的里戈场景上按原生比例尺对照黄色虚线预测框与青色参考轮廓。影像与标注来自 [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings)（2026，Apache-2.0）。

![建筑检测结果回投到卫星影像的四处局部视图](docs/assets/showcase/07-building-footprints.png)

### 桌面启动器实例与业务包拼装

启动前核查本机环境、勾选均衡业务包组合并查看跨实例共享用量。

![桌面启动器中的宿主体检、用量与业务包选择](docs/assets/showcase/08-launcher.png)

### Windows 10 缓冲区洪泛叠加复核

在适配后的 Windows 10 OCI 部署中，230 个入口中有 43 个的 50 米缓冲区与洪泛面相交，共形成 56 对空间匹配。

![Windows 10 工作台中的地铁入口缓冲区与洪泛面](docs/assets/showcase/09-windows-workbench.png)

</details>

<a id="validation"></a>

## 5 · 实测性能、精度与诚实边界

<a id="scorecard"></a>

### 五项同输入任务效率对比

使用同一 `deepseek-flash` 模型和相同输入，在入口缓冲、双期水体指数、地形因子、专题制图交付与三维拾取五项任务上对比“逐步指令”与“目标驱动优化”配置（每项任务独立新进程，均启用工作区上下文预注入）：

| 五项任务合计 | 逐步指令 | 目标驱动优化 | 变化 |
|---|---:|---:|---:|
| 启动至关闭总耗时 | 590.463 秒 | 299.474 秒 | **−49.3%** |
| 总 Token（含输入、输出与缓存命中） | 1,304,329 | 342,315 | **−73.8%** |
| API 请求数（含会话内重试） | 59 | 25 | **−57.6%** |
| 与物理读回核对有偏差的摘要字段 | 2 / 15 | 0 / 15 | **归零** |

扩展至七项目标驱动任务（加入矢量清洗与静水淹没）后，共核对 **21 个摘要字段，偏差为 0**（其中 10 项直接来源于原生 `verifiedFacts` 渲染；模型自由文本论述仍须独立复核）。在单项对照中，两级懒激活将城市栅格任务的首轮输入从 10,075 降至 6,873 Token（−31.8%）；复合适宜性算子将计算耗时从 1,071 毫秒压至 459 毫秒（但因额外检查使整轮总耗时增加 2.9%）。

<a id="verification-status-and-boundaries"></a>

### 几何运算精度与跨域 GeoAI 检测边界

- **坐标回投精度**：在旋转仿射与非对称填充条件下，最大往返误差为 **1.54 × 10⁻¹⁰ 像素**；源图 292 个检查点的回投结果与 GDAL 逆变换最大偏差为 **1.07 × 10⁻⁹ 像素**。
- **单景跨域检测局限**：仅用唐山单景城建影像训练、开罗影像验证（置信度 0.35 下 `mAP@0.50 = 0.5622`）的 YOLO11n 模型，零样本迁移至加拿大林地郊区里戈留出景时，整景 `mAP@0.50` 降至 **0.0138**（122 栋参考建筑中命中 4 栋、误检 16 个、漏检 118 栋，4 对匹配中心误差 P95 为 16.09 像素）。几何坐标高精度不能替代多区域训练覆盖，单景权重不得直接用于业务制图。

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
| `docs/assets/showcase/` | 精选工作台、启动器与 GeoAI 展示截图 |

### 开发与贡献

请先阅读[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)与[贡献指南](CONTRIBUTING.zh.md)。请保持中英文文档同步（`pnpm run verify-translation-pairing`），遵循[仓库说明](AGENTS.md)，并在提交前运行相关[工作流回归测试](scripts/gis-regression/README.zh.md)。反馈 GIS 问题时请附上配置/业务包、引擎版本、CRS、单位、可分享的小型样例与预期结果，并移除密钥和私人路径。

### 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 构建，并集成开源地理空间软件社区的各项专业引擎。

<a id="license"></a>

### 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
