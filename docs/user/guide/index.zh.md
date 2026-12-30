# 使用 Web UI

[English](index.md) | 中文

使用 Master GIS Harness 的 Web 工作台检查空间数据集、审批工作流并核验成果。可以直接打开已部署的工作台、使用桌面启动器，或按[源码快速开始](../../../README.zh.md#run)启动。[GIS 配置指南](../../gis/operations.zh.md#set-up-the-workbench)

在桌面启动器的左侧工作区栏选择工作区。主场景卡显示当前任务和能力标签。通过**快速切换**更换场景，或在底部启动栏的**整合包选择器**中指定整合包。若启动受阻，打开**设置 → 环境诊断**。查看 Doctor 的整体徽标及各项能力的**就绪**、**功能受限**或**未就绪**徽标，按提示处理后重新运行**环境体检**。[桌面启动器指南](../../../apps/gis-launcher-desktop/README.zh.md#quick-start)

## 配置模型

使用桌面启动器时，如有提示，在系统密码对话框中输入提供方密钥，然后在 Web 工作台选择模型。通过源码启动时，在**设置 → 模型**中添加并保存提供方，再选择模型。[模型配置](./providers.zh.md)

## 选择工作区

选中启动时指定的工作区，或通过**选择工作区**添加已配置的工作区目录。首次通过源码启动 Web UI 时，选中工作区后才能使用会话输入框。在工作区内使用数据副本，并分别存放输入和输出。

在**设置 → 常规**的**主题预设**中选择经典制图（Cartographic Classic）、暖色测绘（Warm Survey）或高对比野外（High-Contrast Field）。三套配色的工作台文字在浅色和深色模式中均达到 WCAG AA 对比度要求。通过**工作台密度**选择紧凑（`compact`）、默认（`default`）或宽松（`comfortable`），独立调整间距与文字大小。

## 查找并启用能力

在**内容中心**浏览**部署包与内置目录**。目录卡片涵盖 20 个签名 `.dspack` 整合包、5 个智能体预设和内置能力。可按任务、领域或工具搜索，并按健康状态和挂载状态筛选。Doctor 尚未观测到就绪状态时，健康状态显示**未知**。使用后端前先查看当前诊断结果。

- 如需延迟加载的 `lib` 工具，在会话空闲时暂存选择。所选工具在下一步启用，无需重启实例。
- 如需当前部署提供的智能体预设，在会话首轮前使用预设选择器。会话已开始时，在新会话中选择预设。
- 如需未挂载的部署整合包，在启动器中预览并确认该工作区的整合包切换。确认后，正在运行的工作区会重启 GIS 实例。针对所选部署重新运行 Doctor。[能力发现与整合包选择](../../gis/operations.zh.md#activate-domain-tools)

用自然语言描述所需成果。省略文件名时，智能体会先检查工作区，再询问仍缺少的决策。遇到能力缺口时，查看返回的工具和整合包建议、缺少的后端条件或策略限制。若被策略阻止，先由操作人员处理，再尝试运行。

## 预览数据并附加选区

预览工作区文件或 GIS 工具成果，检查其空间范围和坐标参考系（CRS）。使用**加载图层**对比。

- **矢量。** 卷帘模式只能选中在分隔线相应一侧绘出的要素。并排模式使用两个画布，按点击画布中显示的图层拾取。
- **CRS 与单位。** 预览通过 GDAL OSR 获取投影线性单位及其换算为米的系数，地理坐标以度显示。若任一图层的 CRS 或单位无法解析，先单独查看，待源数据得到确认后再对比。
- **栅格。** 查看各采样波段的 32 分箱直方图。

强制颜色模式（`forced-colors`）下，地图控件和直方图使用系统配色。[预览与图层对比](../../gis/visualization-studio.zh.md#data-preview-and-layer-comparison)

选中地图要素或属性表中的行，再选择**添加选择到对话**。选区会附加到当前草稿。草稿为空且未变化时，选择建议问题还可以插入可编辑的文字。核对文字和附件后手动发送。[预览和地图选择](../../gis/visualization-studio.zh.md#map-selection-and-visual-review)

<a id="run-a-task"></a>

## 运行任务

在已存放矢量数据集的工作区开启会话，向 agent（智能体）提供输入文件相对于工作区的路径。

> 检查我的矢量图层的坐标参考系和几何。起草一个工作流，将图层另存为采用 EPSG:4326 的 GeoPackage。运行前先给我看工作流。

1. 在**工作流**中打开草稿。如果源坐标参考系不明确，向数据提供方确认。宿主提供 `displayReason` 时，面板用当前语言说明审批原因与任务影响。核对卡片中的六个字段，包括运行修订号、执行租约代次，以及流程图与依赖、输入与参数、锁定资产、资源预算的四项可复制摘要。确认输出路径和作业范围，再选择**允许一次**。绑定项发生变化后须重新审批。[审批卡](../../gis/operations.zh.md#use-the-workbench-and-review-approvals)
2. 在**工作流**中跟踪运行，并查看对话中的 GIS 工具卡。根据结果，卡片上的按钮可打开受支持的预览、跳转到工作流、查看推荐整合包，或填入空白草稿供你编辑后发送。查看已报告的阶段及阻断原因，再检查节点回执，决定是否重试或确认输出已完成。运行结束后，用独立的 GIS 阅读器打开 GeoPackage，核验要素数量、属性、CRS 和几何有效性。[工作流监控与回读](../../gis/workflows.zh.md#use-the-workbench-and-confirm-the-run)
3. 按需将核验后的成果导出为工程 ZIP，将运行记录导出为 RO-Crate。之后可重新打开已保存的会话，查看工作流和回执。[工作流交付](../../gis/workflows.zh.md#deliver-engineering-and-ro-crate)

## 继续使用

### GIS 工作流程与工作台手册

- [GIS 操作与整合包选择](../../gis/operations.zh.md)
- [数据预览与制图](../../gis/visualization-studio.zh.md)
- [工作流、批处理与交付](../../gis/workflows.zh.md)
- [领域计算速查](../../gis/domain-recipes.zh.md)
- [GeoAI 训练与评测](../../gis/geoai.zh.md)
- [创造模式与本地扩展](../../gis/creation-mode.zh.md)

### Harness、开发者参考与升级归档

- 使用[模型提供方指南](./providers.zh.md)、[网络代理指南](./network-proxy.zh.md)和 [Web 反向代理指南](./public-deployments.zh.md)配置通用 Harness。
- 使用[插件索引与发现](./plugin-market.zh.md)或[记忆 MCP](./mcp-memory.zh.md)扩展 Harness。通过 [Python SDK](./python-sdk.zh.md)、[GitHub 评审会话](./github-review.zh.md)或[会话内提醒](./schedule.zh.md)配置自动化。
- 通过[插件开发基础](../develop/basic/index.zh.md)、[Cordis 框架指南](../develop/framework/index.zh.md)和[进阶教程](../develop/practice/index.zh.md)开发 Harness 插件。
- 如需迁移现有安装，请[按发行版本查阅升级归档](../../upgrade-guide/)。
