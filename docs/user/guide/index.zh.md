# 使用 Web UI

[English](index.md) | 中文

使用 Master GIS Harness 的 Web 工作台检查空间数据集、审批工作流并核验成果。通过[桌面启动器或源码快速开始](../../../README.zh.md#run)打开工作台。若启动器阻止启动，在**设置 → 环境诊断**中检查所选整合包和运行环境。[GIS 配置指南](../../gis/operations.zh.md#set-up-the-workbench)

## 配置模型

使用桌面启动器时，如有提示，在系统密码对话框中输入提供方密钥，然后在 Web 工作台选择模型。通过源码启动时，在**设置 → 模型**中添加并保存提供方，再选择模型。[模型配置](./providers.zh.md)

## 选择工作区

选中启动时指定的工作区，或通过**选择工作区**添加已配置的工作区目录。首次通过源码启动 Web UI 时，选中工作区后才能使用会话输入框。在工作区内使用数据副本，并分别存放输入和输出。

打开**内容中心**检查整合包和工具是否可用。在二维预览中打开矢量图层或栅格，查看空间范围与坐标参考系（CRS）。预览栅格时也可查看波段直方图。地图和直方图随 Web 工作台的浅色或深色主题调整。[预览和地图选择](../../gis/visualization-studio.zh.md#map-selection-and-visual-review)

<a id="run-a-task"></a>

## 运行任务

在已存放矢量数据集的工作区开启会话，向 agent（智能体）提供输入文件相对于工作区的路径。

> 检查我的矢量图层的坐标参考系和几何。起草一个工作流，将图层另存为采用 EPSG:4326 的 GeoPackage。运行前先给我看工作流。

1. 在**工作流**中打开草稿。如果坐标参考系不明确，向数据提供方确认。核对审批卡中的流程图、参数与输入、锁定资产和资源预算。确认输出路径和作业范围后再批准运行。[审批卡](../../gis/operations.zh.md#use-the-workbench-and-review-approvals)
2. 运行结束后查看回执，并使用独立的 GIS 阅读器打开 GeoPackage。对比要素数量和属性，确认输出的坐标参考系和几何有效性。
3. 按需将核验后的成果导出为工程 ZIP，将运行记录导出为 RO-Crate。之后可重新打开已保存的会话，查看工作流和回执。[工作流交付](../../gis/workflows.zh.md#deliver-engineering-and-ro-crate)

## 继续使用

- [GIS 操作与整合包选择](../../gis/operations.zh.md)
- [数据可视化与制图](../../gis/visualization-studio.zh.md)
- [创造模式与本地扩展](../../gis/creation-mode.zh.md)
- [工作流与批处理](../../gis/workflows.zh.md)
- [GeoAI 训练与评测](../../gis/geoai.zh.md)
- [专业领域计算速查](../../gis/domain-recipes.zh.md)
- [在反向代理之后发布 Web UI](./public-deployments.zh.md)
- [使用 Python SDK](./python-sdk.zh.md)
- [创建第一个插件](../develop/basic/index.zh.md)
