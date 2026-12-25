---
description: "导入科学格网与地理表，编排节点工作流与多维批处理，并导出工程归档与 RO-Crate 科研包。"
---

# 科学数据、批处理汇总与科研复现

[English](workflows.md) | 中文

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 2（科学数据格式）**与**能力体系 3（长流程节点编排、多维批处理与可复现交付）**：覆盖 NetCDF/HDF5/Zarr/GeoParquet 导入、可视化 DAG 编排、表驱动批处理对比及双出口交付。

**目录**

- [前提与整合包](#prepare-data-and-activate-capabilities)
- [科学格式导入与目录刷新](#ask-the-ai-directly)
- [节点工作流编排与审批](#use-the-workbench-and-confirm-the-run)
- [表驱动批处理与跨运行对比](#run-a-table-driven-batch)
- [工程归档与 RO-Crate 交付](#verify-deliverables-and-scientific-limits)
- [故障排查](#recover-from-common-errors)
- [运行边界](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提与整合包

安装 `gis-pack-foundation.dspack` 支持科学格式导入、工作流画布与交付。使用本地 Python 算子或自定义读取器时，在单独授权实例选用 `gis-pack-geoai-dev.dspack`；使用签名 QGIS 脚本或模型时加装 `gis-pack-qgis.dspack`。由操作员登记输入、批准输出目录并准备离线科学计算运行时。[整合包选择](operations.zh.md#activate-domain-tools)

| 任务 | 签名整合包与示例输入 |
| --- | --- |
| 全年降水时间序列导出 | `gis-pack-foundation.dspack` — NOAA GPCP 2024 年北美东北部月度/日度 NetCDF 子集，以及同月度格网的本地 HDF5、无分片 Zarr v3、无过滤器 Zarr v2 副本（保留日期、坐标与单位）。 |
| 地理数据表复制 | `gis-pack-foundation.dspack` — 纽约行政区与 GPCP 统计生成的 GeoParquet，以及 NOAA GHCN-Daily 站点 CSV（站点与格网单位分开记录）。 |
| 川西四流域批处理对比 | `gis-pack-foundation.dspack` — 岷江子流域 GeoPackage、哥白尼高程栅格及每流域一份带质量标记的 HDF5 子集。 |

<a id="ask-the-ai-directly"></a>

## 科学格式导入与目录刷新

1. **目录刷新。** 由主机操作员刷新已登记的 NetCDF、HDF5、Zarr（完整目录及分块）或 GeoParquet 元数据，核对变量、维度、CRS、时空范围、几何列与字段结构。[科学数据元数据刷新](../../packages/gis/metadata-index/README.zh.md)
2. **导出请求。** 指定变量、时间范围与独立输出文件（全年降水导出全部期次，GeoParquet 按原格式复制）。
3. **独立读回。** 核对 GeoTIFF 波段时序、格网尺寸、CRS、单位及缺值掩膜，以及 GeoParquet 几何与边界框。

> 将已登记的月度和日度降水分别导出为 GeoTIFF 时间序列，按原格式复制行政区 GeoParquet 并保留全部字段和几何。列出每份成果的期数或要素数。

**预期结果。** 独立 GeoTIFF 分别含 12 个月度波段与 366 个日度波段；GeoParquet 副本保留全部 5 个行政区与源字段。

![降水时间序列导出成果及行政区 GeoParquet 副本](../assets/manual/scientific-data-import.png)

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

## 节点工作流编排与审批

1. **DAG 连接。** 在节点画布串联步骤（如将第一步 GeoParquet 副本接入第二步复读复制），并在审批中锁定已登记输入。
2. **四摘要审批。** 核对审批卡上的流程图与依赖、输入与参数、锁定资产及资源预算四组摘要，选择**允许一次**；任意绑定项变更均须重新审批。
3. **执行与核验。** 在**工作流**面板跟踪运行，并对照源数据重开核验两份副本。

> 为行政区 GeoParquet 建一个两步工作流，先完整复制，再从第一份副本读入并另存。提交前请展示已保存的工作流供我审批。

**预期结果。** 两个节点均记录完整回执，两份副本保留全部字段与行政区几何。

### 本地扩展试跑与挂载

1. **离线试跑。** 使用小份获准输入试跑确切版本的 Python 算子、自定义读取器或 QGIS 脚本/模型。
2. **回执核验。** 在试跑回执中核对取值范围、要素保留或缓冲/中心点成果。
3. **绑定审批与挂载。** 在单独授权开发实例确认单次绑定审批卡，由宿主复核摘要并使用实例隔离 Ed25519 密钥本地签名挂载，同时接入激活、自定义读取器与可选 QGIS 后台处理。[创造模式全流程](operations.zh.md#approve-and-activate-extensions) · [QGIS 自定义脚本](qgis-studio.zh.md)

**预期结果。** 挂载快照与本地签名修订版及试跑回执完全一致。

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## 表驱动批处理与跨运行对比

1. **批处理 CSV 表。** 每样本一行，声明唯一标识（`string`）、类型为 `path` 或 `resource` 的输入文件列及输出位置。阈值对比时固定流域与质量规则，仅改变阈值（如 900 米 vs 1,500 米）。
2. **审批与扇出汇总。** 为每次修订申请审批；扇出逐行执行（支持断点续跑与失败跳过），汇总节点读取经核验的行级产物。
3. **跨运行对比。** 先核对完成、复用、跳过与失败行数，再在单位与指标定义一致的前提下按唯一标识对比。

> 比较四个流域在 900 米和 1,500 米阈值下的运行结果，按流域列出保留像元数并标出状态差异。

**预期结果。** 对比表按流域标识对齐，清晰呈现各阈值下的保留像元数与行状态。

| 指标 | 含义 | 判读方法 |
| --- | --- | --- |
| 保留像元数 | 同时通过质量与阈值筛选的有限像元数。 | 在同一流域、同一格网上对比以衡量阈值影响。 |
| 平均保留像元数 | 纳入汇总各流域的保留像元均值。 | 解读差值前先确认两次汇总包含相同流域。 |
| 完成 / 复用 / 跳过 / 失败 | 行级结果计数。 | 检查跳过与失败行缺口，将复用行等同新运行前先核对回执。 |

![批处理运行、对比表和两个交付归档](../assets/showcase/batch-run-comparison.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## 工程归档与 RO-Crate 交付

1. **双出口导出。** 从已核验运行记录同时导出工程 ZIP 与 RO-Crate 1.1 科研复现包（对比交付时附上汇总表）。
2. **工程归档核对。** 重开成果文件，逐项核对 `manifest.json` 摘要与工作流回执。
3. **RO-Crate 核对。** 检查表格、工作流回执及 `ro-crate-metadata.json` 对输入与步骤的引用，大型外部数据集另行保存可访问副本。

> 找到这些运行的工程归档和 RO-Crate，列出文件位置及各自包含的成果或运行记录。

**预期结果。** 工程归档包含可直接使用的核验成果，RO-Crate 完整保留数据、参数与回执溯源链。

![批处理对比摘要及交付归档位置](../assets/manual/batch-research-delivery.png)

<a id="recover-from-common-errors"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 目录陈旧或缺少坐标范围 | 源数据变更或限量读取未解析出范围。 | 刷新源数据并从源元数据核实范围。 |
| `DUPLICATE_BATCH_KEY` | 批处理 CSV 存在重复键。 | 修正重复行，保存新修订并重新审批。 |
| 编辑后审批失效 | 修订号或四项绑定摘要之一变化。 | 核对保存的修订、重新审批后在**工作流**启动。 |
| 批处理已暂停 | 操作员手动暂停运行。 | 点击**继续**，核对新完成与复用行回执。 |
| 部分行完成但整次运行失败 | 图表等下游步骤失败或被拒。 | 检查已完成行回执并修复失败下游节点。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界

- **格式限制。** 内置读取器支持直角/仿射数值格网、自包含 HDF5（不含外部链接、虚拟数据集或外部过滤器插件）与本地无分片 Zarr v2/v3，并对分块数、解压字节与压缩比设限。[格式与限额](../../packages/gis/io-convert/README.zh.md)
- **核验范围。** 目录刷新限量读取头尾元数据，审批核验完整文件或规范 Zarr 摘要；归档校验确认完整性与回执，科学适用性需独立评估。
- **信任域隔离。** 发布者发行版、开发测试整合包与本地扩展使用独立 Ed25519 密钥；禁止任意 GPU 脚本。[本地扩展信任](../../packages/gis/agent-plugin-creation/README.zh.md) · [返回总览](../../README.zh.md)
