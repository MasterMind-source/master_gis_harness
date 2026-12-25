# Master GIS Harness

**开源 AI 地理空间工程工作台。用自然语言交代任务，确认运行方案，再打开已经核验的地图、数据和报告。**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

[English](README.md) | 中文

[快速开始](#run) · [核心能力](#overview) · [离线包与手册](#architecture) · [实测图集](#live-showcase) · [安全与运行边界](#validation) · [许可证](#license)

<a id="run"></a>

## 快速开始

1. 使用单独取得的可信 GIS 启动器安装签名发行版。Linux 可选用 Bubblewrap 的原生模式，也可选 OCI 模式并配置容器引擎和所需镜像。Windows 和 macOS 选 OCI。[发行版安装](scripts/gis-pack/README.zh.md) · [启动器配置](apps/gis-launcher-desktop/README.zh.md#host-setup)
2. 在启动器中设置模型和费用策略，将提供方凭据存入系统凭据库，再创建带独立工作区的实例。按任务选包，完成环境体检并验证发行版和业务包后启动工作台。[四步开箱配置](docs/gis/operations.zh.md#choose-and-verify-packs)
3. 在 Web 工作台中使用数据副本，先让助手检查图层坐标系和几何。核对运行方案再允许执行，完成后重新打开成果文件核验。[结果卡片与审批](docs/gis/operations.zh.md#use-the-workbench-and-review-approvals)

![已选中 DeepSeek Flash 的 GIS Web 工作台](docs/assets/showcase/workspace.png)

<a id="run-from-source"></a>

### 在 Linux x86_64 上从源码启动

准备 Node.js 24.9 或更高版本、[package.json](package.json) 锁定的 pnpm 版本和 [GIS 运行依赖](deploy/README.zh.md)。在仓库内构建并检查环境，然后为源码配置选择一个独立工作区。

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

打开 `dsh` 输出的本地地址，选择工作区，在 **设置 → 模型** 中配置提供方。[源码配置与部署](deploy/README.zh.md)

<a id="overview"></a>

## 工作台能做什么

- **检查数据、做空间关联并出图。** 核对坐标系，将地图或表格中选中的要素附到对话，调用本地 GIS 引擎完成叠加分析、空间统计和 QGIS 制图。
- **比较不同数据上的工作流结果。** 读取科学格网和空间表格，检查工作流节点与批处理对比。可导出含已核验成果的工程 ZIP，也可导出记录工作流、收据和数据摘要的 RO-Crate。
- **查看地形并规划 GeoAI 试验。** 打开 WebGL2 地形网格，或为空间表格和遥感影像设计地理划分。通过监控查看获准的训练，再用 CPU 对独立留出区评分。
- **创作、审批并管理本地扩展。** 在单独授权的开发实例中，编写 Python 算子、自定义读取器或 QGIS 脚本与模型，通过离线试跑后使用实例隔离的 Ed25519 密钥签名挂载，在新会话中自动发现并运行，并在停用后撤销拦截。

<a id="architecture"></a>

## 离线包与手册

<a id="plugin-architecture"></a>

<a id="packs"></a>

**20 个签名离线 `.dspack` 包**涵盖基础、领域和扩展包，以及由它们组合成的场景包和工作台套装。先选适合当前任务的包，工作台再从选中的包里按需发现并挂载获准的工具。[按任务选包](docs/gis/operations.zh.md#activate-domain-tools) · [插件目录](packages/gis/plugin-catalog/README.zh.md)

- [GIS 快速入门、开箱配置与创造模式](docs/gis/operations.zh.md)
- [城市矢量分析、空间统计与跨运行对比](docs/gis/vector-analytics.zh.md)
- [地形水文、专题制图与 QGIS Studio](docs/gis/qgis-studio.zh.md)
- [科学数据、批处理汇总与科研复现](docs/gis/workflows.zh.md)
- [多源遥感与 GeoAI 建模评测](docs/gis/geoai.zh.md)
- [三维点云与大地测量](docs/gis/3d-survey.zh.md)

<a id="live-showcase"></a>

## 从对话到可核验的成果

以下示例来自真实 `deepseek-flash` 对话。Flash 拟定方案、请求工具操作并解释结果。用户决定是否批准工作流，宿主执行获准的步骤并核验成果文件。[完整实测图集与原始提问](docs/showcase.zh.md)

**下曼哈顿地块。** 专题图统计与每个地块相交的建筑数量，并保留计数为零的地块。Flash 解读已发布的地图。

![下曼哈顿地块的建筑数量图及 Flash 解读](docs/assets/showcase/parcel-map.png)

**岷江流域图册。** Flash 查看随消息附上的地图草稿，调整图层和版面，再分别导出汶川和都江堰的地理 PDF。宿主核验并合成两页。

![岷江图册看图修改、地形预览和带地理坐标的页面](docs/assets/showcase/watershed-map-review.webp)

**纽约地形。** 打开可旋转、可缩放的 WebGL2 网格，查看已核验的 23,562 个三角面。点击网格表面可读取以米为单位的局部坐标。

![Flash 对话旁打开的 WebGL2 地形网格](docs/assets/manual/terrain-viewer.png)

**本地 GIS 扩展闭环。** 在获授权的开发实例中，Flash 编写四川站点统计 Python 算子，一次通过离线试跑并在审批后签名挂载；切换新会话后零提示发现并统计全部 843 条站点，锁内撤销后重试准确返回 `EXTENSION_REVOKED`。

![Flash 对话中的本地扩展发布、锁内撤销与撤销后拦截](docs/assets/showcase/extension-creation-loop.webp)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## 安全与运行边界

- **沙箱内计算。** 支持的任务在一次性、网络隔离的 Bubblewrap 或 OCI 沙箱内运行。签名启动器将提供方凭据留在宿主。实时模型请求会向配置的提供方发送提示词和附加上下文，并可能产生费用。[安全说明](docs/project/SAFETY.zh.md)
- **四摘要审批。** 用户核对工作流图、参数、锁定资产和资源预算的摘要。审批同时绑定修订版本和执行租约代次。获准范围变化后须重新批准。[工作流审批](docs/gis/workflows.zh.md#use-the-workbench-and-confirm-the-run)
- **三域 Ed25519 信任。** 发布者发行版、开发测试包和本地创作扩展各自使用独立的可信密钥。GeoAI 开发包须单独授权，并与旗舰包分开实例启动，使用实例隔离的 `0700`/`0600` 本地扩展密钥，签名发布前可选用 `--check-runtime` 做纯数据归档一致性校验。GPU 训练在宿主租约下使用获准的驱动。[扩展和运行要求](docs/gis/geoai.zh.md#honest-boundaries-and-advanced-tips)
- **零 pickle GeoAI 评估。** 离线 CPU 评估器在预先锁定的地理留出集上为发布的 JSON 表格模型或 ONNX 视觉模型评分。一次完成的四川水面变化试验漏掉留出区全部八个变化标签，F1 和 IoU 都是零。结合独立分数和样本量判断模型的适用范围。[查看训练和留出结果](docs/gis/geoai.zh.md#interpret-offline-evaluation)
- **能力取决于运行环境。** QGIS Mode B 可在配置好的宿主上提供后台预览与处理。Mode A 桌面串流需要 QGIS、Xvfb 和支持 HTML5 的 Xpra。密集重建需要兼容的摄影测量引擎。云连接器独立列入目录，20 个离线包供本地使用。[QGIS 运行要求](docs/gis/qgis-studio.zh.md#stream-the-optional-mode-a-desktop) · [三维运行要求](docs/gis/3d-survey.zh.md#honest-boundaries-and-advanced-tips)

<a id="repository-layout"></a>

## 工作台组件

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 和 [Cordis](https://github.com/cordiverse/cordis) 构建。可继续查看 [GIS 服务](docs/subsystems/gis.zh.md)、[桌面启动器](apps/gis-launcher-desktop/README.zh.md)和[部署方式](deploy/README.zh.md)。

<a id="license"></a>

## 许可证与第三方声明

[MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
