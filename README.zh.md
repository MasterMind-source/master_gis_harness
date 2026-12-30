# master_gis

**Master GIS Harness 是面向生产分析、制图与 GeoAI 的开源地理空间 AI 工作台。** 在同一工作区检查空间数据，编排和审批可重复运行的工作流，并交付经过核验的地图、数据集和运行记录。

[English](README.md) | 中文

[核心能力](#overview) · [整合包与手册](#architecture) · [快速开始](#run) · [GIS 示例](#live-showcase) · [安全与运行边界](#validation) · [许可证](#license)

<a id="overview"></a>

## 核心能力体系

桌面启动器校验签名部署包，并在 Web 工作台中打开私有工作区。agent（智能体）规划任务并请求调用工具。获批作业在隔离工作进程中执行，执行前由宿主服务校核工作区访问权限、坐标参考系（CRS）、单位和资源预算。

### 1. 适配空间数据处理的 Agent 闭环与任务规划

Web 工作台和桌面启动器支持浅色和深色主题，并适配系统的 `forced-colors` 配色。GIS 面板的文字和状态标签在两种主题下均达到 WCAG AA 对比度要求。打开**内容中心**可查看已选整合包、可用工具和本地扩展。在获授权的开发实例中，创造模式可生成 Python 算子、自定义编解码器及 QGIS 脚本或模型，并离线试跑。审批通过后，由宿主在本地签名和挂载。

### 2. 丰富的空间数据格式、基础算子与出图能力

预览二维矢量图层与栅格，地图和波段直方图随主题调整。可将选中的要素附加到会话，或在三维视图查看地形和点云。可运行矢量叠加、地形水文分析、遥感处理、测绘计算和空间统计，也可制作专题地图及标注、排版 GeoPDF 图册和导出统计图表。

### 3. 长流程节点编排、多维批处理与可复现交付

在可视化 DAG 中连接分析和制图节点，并从检查点恢复 CSV 批处理。工作流存储使用 SQLite（`SCHEMA_VERSION = 4`）。重新打开以 v4 格式保存的会话可查看其中的工作流运行记录和回执。独立回读成果后，可将核验过的文件导出为工程 ZIP，或将输入摘要、工作流参数和回执打包为 RO-Crate。

### 4. GeoAI 空间建模、训练与评测

按地理区域划分影像和表格数据集。由获准的训练器在独占 GPU 租约下使用 NVIDIA CUDA 训练，并在工作台查看实时指标。单独审批后，由独立的离线 CPU 工作进程在冻结的地理留出集上为已发布的 ONNX 视觉模型或 JSON 表格模型评分。

### 5. 集成 QGIS 及主流开源地学生态

PyQGIS Mode B 支持无界面预览及 Processing，包括图层样式、属性选择和布局。可选的 Mode A 借助 Xvfb 和支持 HTML5 的 Xpra，在配置好的 Linux 主机上串流原生 QGIS 桌面。Linux 原生后端通过 Bubblewrap 运行支持的 GDAL/OGR、PyQGIS、PDAL 和 GRASS 作业。Docker 使用获准的本地 OCI 镜像。`cpu` 运行通用 GIS 作业，`saga` 运行 SAGA GIS，`sci` 处理科学数据格式和分析。`gpu` 运行获准的 NVIDIA CUDA 训练器，`eval` 在 CPU 上独立完成留出集评分。

<a id="architecture"></a>

## 整合包与操作手册

<a id="plugin-architecture"></a>

<a id="packs"></a>

目录包含 **120 个正式条目**（30 个 `core`、88 个 `lib`、2 个 `cloud`）、**158 项工具**和 **110 项工作流约定**。部署可选用 **20 个签名 `.dspack` 整合包**和 **5 个编译预设**。工作台按所选整合包按需发现和挂载工具，宿主策略单独控制文件访问及执行权限。[整合包选择](docs/gis/operations.zh.md#activate-domain-tools) · [插件目录](packages/gis/plugin-catalog/README.zh.md)

第一次运行任务可阅读 [Web 工作台用户指南](docs/user/guide/index.zh.md)，也可按目标查阅 GIS 手册。

| 目标 | 手册 |
| --- | --- |
| 安装、选包和诊断运行环境 | [GIS 操作指南](docs/gis/operations.zh.md) |
| 查看图层、使用 QGIS 和制作地图 | [数据可视化与制图](docs/gis/visualization-studio.zh.md) |
| 编写和管理本地扩展 | [创造模式](docs/gis/creation-mode.zh.md) |
| 审批工作流、运行批处理和导出成果 | [工作流与交付](docs/gis/workflows.zh.md) |
| 训练和评测空间模型 | [GeoAI](docs/gis/geoai.zh.md) |
| 按领域或数据格式选用算子 | [专业领域计算速查](docs/gis/domain-recipes.zh.md) |

<a id="run"></a>

## 快速开始

1. 按发布者提供的摘要校验平台归档，再使用随附的 Node.js 运行安装程序。打开已安装发行版中的桌面启动器。[安装工作台](docs/gis/operations.zh.md#set-up-the-workbench)
2. 如有提示，在启动器打开的系统密码对话框中输入提供方密钥。选定工作区及场景或整合包，点击**启动 master_gis**。若启动受阻，打开**设置 → 环境诊断**。[启动器指南](apps/gis-launcher-desktop/README.zh.md#quick-start)
3. 在 Web 工作台选择工作区并预览数据副本。让 agent 先检查坐标参考系和几何，再起草工作流。核对审批内容，执行完成后重新打开成果文件。[运行 GIS 任务](docs/user/guide/index.zh.md#run-a-task)

![已打开工作区的 GIS Web 工作台](docs/assets/showcase/workspace.png)

<a id="run-from-source"></a>

### Linux x86_64 源码启动

安装 Node.js 24.9 或更高版本、[package.json](package.json) 锁定的 pnpm 版本和 [GIS 运行依赖](deploy/README.zh.md)。在仓库根目录构建工作台、检查运行环境并在独立工作区启动。

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

打开命令输出的本地地址，选择工作区，并在**设置 → 模型**中配置模型。[模型配置](docs/user/guide/providers.zh.md)

<a id="live-showcase"></a>

## GIS 实测图集

- **地块分析。** 统计与下曼哈顿各地块相交的建筑数量，保留零计数地块，并将结果绘制成图。
- **流域图册。** 检查并调整汶川和都江堰的地图版面，再交付带地理配准的 GeoPDF 页面。
- **地形查看。** 打开三维地形网格，拾取表面点并读取以米为单位的局部坐标。

[GIS 图集与示例提示词](docs/showcase.zh.md)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## 安全与运行边界

- **运行环境诊断。** Doctor v2 检查六个能力层级。签名版启动器可读取时，还会显示资源 Broker 的实时可用容量和过期租约数量。在 Linux Docker 上，GPU 探测可回退到不依赖 CDI 的设备映射。GPU 就绪要求在获准镜像中完成 CUDA 计算。Windows 和 macOS 启动器部署需要 Linux OCI 引擎。[运行环境配置](docs/gis/operations.zh.md#platform-maturity)
- **审批与隔离。** 宿主将工作流审批绑定到流程图、参数与输入、锁定资产和资源预算四项摘要，同时校验运行修订号、租约代次和部署标识。获批计算在断网工作进程中执行。工作进程按封闭 schema 报告错误代码、阶段、原因和允许披露的细节。[工作流审批](docs/gis/workflows.zh.md#use-the-workbench-and-confirm-the-run)
- **限定范围的制图交付。** 制图导出器核对指定的 `layout.png` 是否属于发起会话中已完成的调用，并与回执及其清单一致。导出器检查文件大小、摘要和 PNG 文件签名，再将图像写入独立 ZIP。[制图导出](packages/gis/delivery-export/README.zh.md)
- **信任、网络访问与凭据。** 发布者发行版、开发测试整合包和本地扩展属于三个独立的 Ed25519 信任域，各自固定可信密钥。公共网页抓取和数据集下载对 IPv4 与 IPv6 执行 SSRF 检查，涵盖重定向。启动器使用操作系统凭据存储，或在 Linux 上使用显式授权的仅内存模式。运行时仅宿主代理使用凭据。模型请求会将提示词和附加上下文发送给已配置的提供方。[安全说明](docs/project/SAFETY.zh.md) · [启动器凭据策略](packages/gis/launcher-core/README.zh.md#host-policy)

<a id="repository-layout"></a>

## 工作台组件

Master GIS Harness 使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 执行 agent 任务并持久保存会话，使用 [Cordis](https://github.com/cordiverse/cordis) 按部署组合 GIS 插件。[GIS 服务](docs/subsystems/gis.zh.md) · [桌面启动器](apps/gis-launcher-desktop/README.zh.md) · [部署说明](deploy/README.zh.md)

<a id="license"></a>

## 许可证与声明

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
