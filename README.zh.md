# master_gis

**开源 AI 地理空间工程工作台，提供五大核心能力，完整目录含 20 个签名整合包。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![20 signed packs](https://img.shields.io/badge/integrated_packs-20-21618c)](#packs)

[English](README.md) | 中文

[核心能力](#overview) · [整合包与手册](#architecture) · [快速开始](#run) · [实测图集](#live-showcase) · [安全与边界](#validation) · [许可证](#license)

<a id="overview"></a>

## 核心能力体系

master_gis 将 AI 规划与 GIS 引擎、可视化工作流、GeoAI 建模和 QGIS 工作室结合起来。需要审批的计算与写入任务经过空间预检、人工审批、沙箱执行、独立回读与可追溯交付。

### 1. 适配空间数据处理的 Agent 闭环与任务规划

- **空间上下文与工具发现。** 管理工程会话与工作区元数据。实际可用工具取决于整合包选择、配置和授权。用户可将二维地图选区或三维地形拾取的表面点传给 Agent。
- **长会话上下文。** 模型所见历史将符合条件的历史代码与大型载荷替换为回读引用。GIS 会话默认自动压缩（compaction），按确定性规则脱敏，并在每次请求中重新投影经核验的 GIS 状态。
- **空间感知校核与安全执行。** 只读发现用于查看可用数据与工具。宿主服务管理工作区访问并校核坐标系、单位和资源预算。获批的计算与写入任务使用断网工作进程，成果经独立回读并留存可追溯回执。
- **自扩展“创造模式”。** 遇到未内置的新格式或新算法时，由 AI 生成 Python 算子、自定义读取器或 QGIS 脚本/模型，经离线沙箱自动试跑验真、人工单次确认后本地签名零重启热挂载，支持跨会话自动发现与锁内撤销。

### 2. 丰富的空间数据格式、基础算子与出图能力

- **多源数据格式与流式计算。** 支持 GeoTIFF、Shapefile、GeoPackage 和 LAS/LAZ。科学 OCI 运行时为 NetCDF、HDF5、Zarr、COG 和 GeoParquet 提供内置解码，支持时间切片与 QA 掩膜。普通工作站可分块处理大影像。
- **全领域空间与科研算子。** 封装 118 个本地插件模块（30 核心 + 88 按需加载），涵盖矢量/栅格分析、拓扑投影、地形水文、多源遥感（光谱/变化检测/SAR/高光谱/LiDAR）、测绘平差、摄影测量、点云三维与路网轨迹；配套离线科研容器支持长时序趋势、时空精度验证、守恒重采样、克里金等高频分析。
- **地图要素多选。** 数据集面板（`DatasetPane`）支持附加同一图层的多个要素，附件受单轮与单快照预算约束。
- **专业制图与统计图表。** 支持专题分级、智能标注、多页地理配准 GeoPDF 图册输出（可配置 `smart`、`even` 或 `all` 页级质检策略），以及散点密度、时序、箱线、误差分布、特征重要性/PDP 等出版级统计图表（PNG/SVG/PDF）。

### 3. 长流程节点编排、多维批处理与可复现交付

- **可视化节点工作流。** 提供类 ComfyUI 的节点编排画布，将空间分析、专业制图、QGIS 处理与自定义算子串成端到端长流程，支持基于 schema 的参数表单、局部增量重算与单节点检查。
- **运行监控与回执。** 工作台轮询轻量运行摘要（`getRunSummary`），按需查看经核验的节点回执与原生事实（`listNodeEvidence`）。工作流 SQLite schema 版本（`SCHEMA_VERSION`）为 4。
- **表驱动多维批处理。** 支持导入 CSV/Manifest 清单表，按“产品 × 年份 × 区域/站点”等复合键批量配对运行，具备断点续跑、失败跳过与跨运行对比汇总表能力。
- **工程与科研双出口交付。** 一键导出工程交付包（已核验数据 + 地图/图册 + 图表 + 质检报告），或轻量化的 RO-Crate 1.1 科研复现包（锁定输入数据哈希、流程、参数、回执与环境版本）。

### 4. GeoAI 空间建模、训练与评测

- **空间视觉与表格建模。** 支持遥感影像切片、空间防泄漏数据集划分、投影拼接、目标检测/分类/分割/回归模型训练，以及表格型空间机器学习建模与特征归因。
- **硬件自适应与显存治理。** 自动识别本机 CPU、内存与 NVIDIA CUDA 显卡，自适应生成训练配置，并以单进程显存租约和遥测核查防止 OOM。
- **训练监控。** Web 面板通过会话授权的 RPC 跟踪实时训练指标，限制指标存储量、读取量和图表点数。
- **离线安全评测。** 模型评测在零 pickle 反序列化风险的断网隔离 CPU 环境中完成（ONNX 视觉模型与 JSON 表格模型），保障结果可靠与主机安全。

### 5. 集成 QGIS 及主流开源地学生态

- **嵌入式 QGIS 实时工作室。** 在工作台内嵌基于 PyQGIS 的实时交互预览与属性工作区，支持调样式、过滤表达式、属性表与地图双向点选联动、布局微调、多工程切换及崩溃草稿恢复，同时预留可选的 Mode A 原生桌面按需串流方案。
- **QGIS 算子扩族与热插拔。** 扩展常用 QGIS Processing 算法族（含水文多输出），并支持热插拔自定义样式（`.qml`）、布局模板（`.qpt`）及沙箱隔离运行的自定义脚本与 `.model3` 模型。
- **主流开源引擎集成与整合包分发。** 集成 GDAL/OGR、GRASS GIS、SAGA GIS、WhiteboxTools、PDAL、OTB、COLMAP、OpenDroneMap、RTKLIB 与 PostGIS，支持本地部署。完整目录含 **20 个签名整合包（`.dspack`）**。

<a id="architecture"></a>

## 整合包与操作手册

<a id="plugin-architecture"></a>

<a id="packs"></a>

目录共有 120 个正式条目（30 个核心、88 个库、2 个云连接器），登记 158 项工具声明（157 项本地、1 项云端）和 110 项工作流约定。**20 个签名整合包（`.dspack`）**将 118 个本地模块组织为基础包、领域包、扩展包、场景包和工作台套装。发行版默认暂存时排除开发包，须在 `stage` 末尾显式加 `--include-dev` 才会纳入。工作台从所选整合包中按需发现并挂载获准工具。[按任务选包](docs/gis/operations.zh.md#activate-domain-tools) · [插件目录](packages/gis/plugin-catalog/README.zh.md)

| 能力模块 | 核心整合包 | 对应操作手册 |
| --- | --- | --- |
| 1. 工作台配置与 Agent 闭环 | `gis-pack-foundation` | [快速开始与环境配置](docs/gis/operations.zh.md) |
| 2 与 5. 地图交互与专业制图 | `gis-pack-cartography-pro`、`gis-pack-qgis`、`gis-pack-3d-pointcloud` | [数据展示、交互与专业制图](docs/gis/visualization-studio.zh.md) |
| 1. 创造模式与本地扩展 | `gis-pack-geoai-dev` | [创造模式与扩展管理](docs/gis/creation-mode.zh.md) |
| 3. 节点工作流、批处理与交付 | `gis-pack-foundation`、`gis-pack-geoai-dev` | [计算流程编排、批处理与交付](docs/gis/workflows.zh.md) |
| 4. 空间建模与离线评测 | `gis-pack-remote-sensing`、`gis-pack-scenario-change-detection`、`gis-pack-geoai-dev` | [GeoAI 空间建模与离线评测](docs/gis/geoai.zh.md) |
| 2 与 5. 空间与科研算子 | `gis-pack-vector-data`、`gis-pack-terrain-hydro`、`gis-pack-spatial-analytics`、`gis-pack-scenario-aerial-reconstruction`、`gis-pack-geodesy-survey` | [专业领域计算速查](docs/gis/domain-recipes.zh.md) |

<a id="run"></a>

## 快速开始

1. **从平台归档安装。** 核对发布者提供的归档摘要，再使用随附 Node 运行首次安装程序。签名发行版会安装到当前用户的私有应用数据目录。打开随附的 **master_gis** 桌面启动器。
2. **启动工作区。** 如有提示，在操作系统原生密码对话框中输入 API 密钥。选择工作区和场景，点击**启动 master_gis**。打开右侧栏的**内容中心**，查看可用能力与扩展。[启动器配置与诊断](docs/gis/operations.zh.md#set-up-the-workbench) · [内容中心](docs/gis/creation-mode.zh.md#gis-content-center)
3. **核对、审批与回读。** 在数据副本上作业，先检查坐标系与几何，核对审批摘要再执行，完成后独立打开成果文件复核。[审批与成果核验](docs/gis/operations.zh.md#use-the-workbench-and-review-approvals)

[下载公共数据](docs/gis/operations.zh.md#find-and-download-public-data) · [交付统计图表](docs/gis/workflows.zh.md#deliver-a-standalone-chart)

![已选中 DeepSeek Flash 的 GIS Web 工作台](docs/assets/showcase/workspace.png)

<a id="run-from-source"></a>

### Linux x86_64 源码启动

准备 Node.js 24.9 及以上版本、[package.json](package.json) 锁定的 pnpm 版本和 [GIS 运行依赖](deploy/README.zh.md)，构建、体检后在独立工作区启动：

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

打开 `dsh` 输出的本地地址，选择工作区，在 **设置 → 模型** 中配置提供方。[部署说明](deploy/README.zh.md)

<a id="live-showcase"></a>

## GIS 实测图集

以下示例均来自真实 `deepseek-flash` 会话：Flash 负责规划、发起工具调用与结果解读，宿主负责审批校验、沙箱执行与独立回读。[完整实测图集与原始提问](docs/showcase.zh.md)

- **本地 GIS 扩展闭环（能力 1）。** 在获授权的开发实例中，Flash 编写四川站点统计 Python 算子。离线试跑通过且用户批准后，宿主签名并挂载算子。新会话未注入扩展清单或快照线索，Flash 发现扩展并统计全部 843 条站点。锁内撤销后，重试返回 `EXTENSION_REVOKED`，被拒调用未写入新成果。

![Flash 对话中的本地扩展发布、锁内撤销与撤销后拦截](docs/assets/showcase/extension-creation-loop.webp)

- **下曼哈顿地块建筑计数（能力 2）。** 统计与各地块相交的建筑数量并保留零计数地块，Flash 解读成图图例与分布。

![下曼哈顿地块的建筑数量图及 Flash 解读](docs/assets/showcase/parcel-map.png)

- **岷江流域图册看图修订（能力 5）。** Flash 对照附图调整图层顺序和版面，分别导出汶川和都江堰两页带地理坐标的 GeoPDF。

![岷江图册看图修改、地形预览和带地理坐标的页面](docs/assets/showcase/watershed-map-review.webp)

- **纽约三维地形网格预览（能力 2 与 5）。** 打开已核验 23,562 个三角面的 WebGL2 网格，支持表面点击读取米制局部坐标。

![Flash 对话旁打开的 WebGL2 地形网格](docs/assets/manual/terrain-viewer.png)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## 安全与运行边界

- **断网沙箱计算。** 支持的作业在一次性、网络隔离的 Bubblewrap 或 OCI 沙箱内运行。提供方凭据留在宿主代理；实时模型请求会向配置的提供方发送提示词与附加上下文并可能产生费用。[安全说明](docs/project/SAFETY.zh.md)
- **四摘要审批。** 宿主记录审批时校验运行修订号、执行租约代次，以及流程图、参数、锁定资产与资源预算四项摘要。审批绑定当前部署，整合包修订号、组合版本或发行版摘要变化时失效。租约代次递增时可保留有效审批，`preserveApprovalIfSafe` 可将有效审批沿用到符合条件的工作流修订。[审批核对](docs/gis/operations.zh.md#use-the-workbench-and-review-approvals)
- **三域 Ed25519 信任。** 发布者发行版、开发测试整合包与本地扩展使用各自固定的可信密钥。建议为 `gis-pack-geoai-dev` 使用独立实例。启动器要求该包与 `gis-pack-workbench-all` 在同一组合中互斥，并支持在同一实例中先后切换。校验和启动开发整合包各需一份新的单次授权。POSIX 宿主上的开发实例使用隔离的 `0700` 密钥目录和 `0600` 私钥。在发行签名工具的 `sign` 或 `test-sign` 命令末尾加 `--check-runtime`，可将归档内容与 `runtime/packages` 下的 `lib/` 暂存副本比对。GPU 训练在宿主租约下使用获准驱动。[创造模式](docs/gis/creation-mode.zh.md) · [GeoAI 运行边界](docs/gis/geoai.zh.md#honest-boundaries-and-advanced-tips)
- **零 pickle GeoAI 评测。** 离线 CPU 评估器在冻结地理留出集上评估 JSON 表格模型或 ONNX 视觉模型。一次完成的四川水面变化试验漏掉留出区全部 8 个变化标签（F1 与 IoU 均为 0），需结合独立分数与样本量判断适用范围。[离线评测说明](docs/gis/geoai.zh.md#interpret-offline-evaluation)
- **环境依赖边界。** QGIS Mode B 在配置好的宿主提供无界面预览与 Processing。Mode A 串流另需 QGIS、Xvfb 与支持 HTML5 的 Xpra。COLMAP 负责匹配与稀疏重建。稠密点云和正射影像使用获准的 OpenDroneMap 配方。云连接器目录中的 Google Earth Engine 是禁用候选。OGC 仅验证了通过回环 HTTPS 调用同步 Processes，WPS 尚未验证。[QGIS Mode A 运行要求](docs/gis/visualization-studio.zh.md#stream-the-optional-mode-a-desktop) · [三维与专业领域边界](docs/gis/domain-recipes.zh.md#honest-boundaries-and-advanced-tips)

Linux x86_64 已通过端到端验证。Windows、macOS、Docker Desktop 与 Podman Machine 集成，以及原生 ARM64 和 GPU 容器构建均标为 `LIMITED`，仍待真机验收。[平台验证矩阵](docs/gis/operations.zh.md#platform-maturity)

<a id="repository-layout"></a>

## 工作台组件

master_gis 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis) 构建。延伸阅读：[GIS 服务](docs/subsystems/gis.zh.md) · [桌面启动器](apps/gis-launcher-desktop/README.zh.md) · [部署方式](deploy/README.zh.md)。

<a id="license"></a>

## 许可证与声明

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
