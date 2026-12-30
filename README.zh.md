# master_gis

[English](README.md) | 中文

Master GIS Harness 是一款用于空间分析、制图与 GeoAI 的开源 GIS 工作台。可在 Web 工作台中直接描述任务，也可通过桌面启动器打开隔离实例。检查输入、审批工作流，并重新打开交付文件核对内容。

[快速开始](#run) · [GIS 工作流程与手册](#packs) · [运行边界](#validation) · [Harness 参考与升级归档](#repository-layout) · [许可证](#license)

<a id="run"></a>

## 快速开始

1. 核验并安装适用于当前平台的签名发行版，在桌面启动器中打开 **master_gis**。[安装工作台](docs/gis/operations.zh.md#set-up-the-workbench)
2. 选择工作区及场景或整合包，再点击**启动 master_gis**。如果启动受阻，在**设置 → 环境诊断**中查看受影响的能力。[启动器指南](apps/gis-launcher-desktop/README.zh.md#quick-start)
3. 将输入放入当前工作区的 `data/`，描述所需成果。未提供文件名时，智能体会先检查工作区。仍缺少关键决策时，它会合并成一个问题。批准写入前，先核对拟用输入与拟生成的成果。[数据接收与预检](docs/gis/operations.zh.md#data-preflight-and-reprojection)

![已打开工作区的 GIS Web 工作台](docs/assets/showcase/workspace.png)

<a id="overview"></a>

<a id="architecture"></a>

<a id="plugin-architecture"></a>

<a id="packs"></a>

<a id="核心能力体系"></a>

<a id="整合包与操作手册"></a>

## GIS 工作流程与工作台手册

| 任务 | 手册 |
| --- | --- |
| 启动工作区、准备输入与处理能力缺口 | [GIS 操作指南](docs/gis/operations.zh.md) |
| 对比图层、将选区附加到对话并在 QGIS 中制图 | [数据预览与制图](docs/gis/visualization-studio.zh.md) |
| 审批工作流、比较 CSV 批次并交付经核验的成果 | [工作流与交付](docs/gis/workflows.zh.md) |
| 为地形、影像、路网、点云等数据选择算子 | [领域计算速查](docs/gis/domain-recipes.zh.md) |
| 训练空间模型并对冻结留出集评分 | [GeoAI](docs/gis/geoai.zh.md) |
| 编写、审批与管理本地扩展 | [创造模式](docs/gis/creation-mode.zh.md) |

目录包含 **120 个正式条目**（30 个 `core`、88 个 `lib`、2 个 `cloud`）、**158 个工具**和 **110 项工作流合约**。在**内容中心**可按任务查找 **20 个签名 `.dspack` 整合包**和 **5 个智能体预设**，并查看挂载与就绪状态。延迟加载的 `lib` 工具可在下一步启用，预设在会话首轮前选择，部署整合包则通过启动器切换并重启实例。[能力发现与整合包选择](docs/gis/operations.zh.md#activate-domain-tools)

<a id="live-showcase"></a>

<a id="gis-实测图集"></a>

### GIS 任务示例

- 统计与每个地块相交的建筑数，保留零匹配地块，并将计数制成地图。
- 按印刷比例审阅流域版式，再为每个图册分幅导出一个带地理配准的 GeoPDF。
- 在三维地形网格上拾取一点，读取以米为单位的局部地表坐标。

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## 安全与运行边界

宿主核对工作区访问权限、输入摘要、审批与资源预算。计算进程在无网络的隔离环境中运行。Doctor 按所选宿主与运行模式报告就绪状态。即使整合包已安装，所需后端仍可能不可用。保留源文件，并将派生结果另存为副本。缺少源 CRS 时，须先核实再做空间计算。[运行环境要求](docs/gis/operations.zh.md#platform-maturity) · [审批与回读](docs/gis/workflows.zh.md#use-the-workbench-and-confirm-the-run) · [安全指南](docs/project/SAFETY.zh.md)

<a id="repository-layout"></a>

<a id="工作台组件"></a>

## Harness、开发者参考与升级归档

Master GIS Harness 使用 DeepSeek Harness 执行智能体任务并持久保存会话，由 Cordis 为各个部署组合 GIS 插件。以下资料涵盖底层 Harness 配置、扩展开发及现有安装的迁移。

- [Web 界面、模型配置与集成](docs/user/guide/index.zh.md)
- [Harness 架构](docs/architecture.zh.md) · [GIS 服务](docs/subsystems/gis.zh.md) · [GIS 插件目录](packages/gis/plugin-catalog/README.zh.md)
- [插件开发](docs/user/develop/basic/index.zh.md) · [部署参考](deploy/README.zh.md)
- [按发行版本查阅升级归档](docs/upgrade-guide/)

<a id="run-from-source"></a>

### Linux x86_64 源码启动

安装 Node.js 24.9+、[package.json](package.json) 固定的 pnpm 版本及 [GIS 运行依赖](deploy/README.zh.md)。在仓库根目录构建工作台、检查环境，并通过专用工作区启动。

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

打开命令输出的本地 URL，选择工作区，并在**设置 → 模型**中配置模型。[模型配置](docs/user/guide/providers.zh.md)

<a id="license"></a>

## 许可证与声明

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
