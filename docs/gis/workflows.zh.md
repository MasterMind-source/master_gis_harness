---
description: "索引科学数据、校验 CSV 批处理、比较已核验的工作流运行，并归档可复现的研究成果。"
---

# 科学数据、批处理汇总与科研复现

[English](workflows.md) | 中文

<a id="gis-node-workflows"></a>

<a id="gis-节点工作流"></a>

<a id="what-problems-it-solves"></a>

## 能解决什么问题

索引 NetCDF、HDF5、Zarr 和 GeoParquet 元数据，并在禁用网络的本地 OCI 沙箱中解码选定的数据。同一离线运行时也能解码云优化 GeoTIFF（COG）的波段或概览层。处理数据前，先根据索引选择变量、时间切片和空间输入。

按样本键展开 CSV 清单，再用 `kind: "reduce"` 节点按确定顺序汇总已核验的结果。图表运行时有适用字体时，可绘制带中日韩（CJK）标签的统计图。你还可以比较同一会话内两次运行的已核验指标，为科学解码按需申请受控的 6 GiB 内存档，并把运行证据与轻量产物归档为 RO-Crate 1.1 ZIP。

**目录**

- [能解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#prepare-data-and-activate-capabilities)
- [直接这样跟 AI 说](#ask-the-ai-directly)
- [界面操作与运行确认](#use-the-workbench-and-confirm-the-run)
- [成果核验与科学边界](#verify-deliverables-and-scientific-limits)
- [常见报错与快速恢复](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="run-a-table-driven-batch"></a>

<a id="运行表驱动批处理"></a>

## 准备数据并启用能力

1. 打开已授权的工作区或其中的可见子目录。使用相对工作区的路径，各级名称均不得以点开头。已授权的 `.zarr` 存储内允许使用 `.zgroup`、`.zarray`、`.zattrs` 和 `.zmetadata` 元数据文件。保持存储及其成员完整，确保可以访问全部成员，并避免使用链接文件。
2. 科学解码需要可信宿主部署。运维人员必须在用 `dsh --profile gis-core` 启动前，将 `GIS_IO_RUNTIME_MANIFEST` 设为实测运行时清单的绝对路径。[配置文件](../../packages/gis/bundle-manifest/profiles.json)将其传给 `gis-io-convert` 的 `runtimeManifest`，缺少该变量时禁用此插件。桌面选包无法提供清单，[supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) 不会从桌面 Launcher 转发该变量。
3. 在 GIS 配置中启用元数据索引和科学 OCI 配置。请宿主使用本地 `gis-oci-sci:v9` 镜像，对每个受支持的文件或 Zarr 根目录调用 `refreshScientific`。`gis_metadata_index.query` 工具读取已有记录。对于符合预览预算的 COG，宿主可用 `refreshPreview` 索引其 GeoTIFF 预览。解码时使用 `gis_format_decode` 并指定 `format: cog`。[科学数据索引](../../packages/gis/metadata-index/README.zh.md)
4. 用 `gis_format_decode` 进行内置科学解码，包括 GeoParquet。如果需要对 NetCDF 或 HDF5 应用 QA 位掩膜，请宿主审核并启用 `lib/` 中已签名的 `cf-qa-scientific-codec`。需要时空校验时，按同样的审核流程启用已签名的 `spatiotemporal-validation` 算子，再调用 `gis_extension_run_operator`。在工作流中使用扩展时，固定已批准的扩展快照。[扩展审批](operations.zh.md#approve-and-activate-extensions) · [科学解码](../../packages/gis/io-convert/README.zh.md)
5. 如需启用 6 GiB 科学解码档，请在启动宿主或桌面 Launcher 前设置 `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6`。`scientific-memory-6gib` 档需要在 `L1_OCI` 中使用 `sci`，并将工作流的 `maxRamMiB` 设为至少 6144。使用标准档时，取消设置该变量。科学元数据检查有自己的内存预算。

每张 CSV 表的列名须非空且唯一，每条记录的单元格数须相同。含逗号、引号或换行的单元格用双引号包裹，内部双引号写成两个双引号。声明选用列的类型，并把工作区路径绑定到对应的输入端口。每个数据源中一个样本键对应一行。关联多张表时，各数据源使用相同的键字段、类型和值。为每个样本指定不同的输出位置。

```csv
dataset,split,slot,path
station-survey,all-sites,1,science/stations-north.parquet
station-survey,all-sites,2,science/stations-south.parquet
```

宿主会拒绝格式错误的表、缺失字段、重复或无法配对的样本键、无效路径、冲突的输出位置，以及在键、输入绑定或输出模板中使用的凭据列。按工作区列表配对时，必须完成授权范围内的全部扫描。文件摘要由宿主测量。[批处理清单与图编译器](../../packages/gis/agent-planning/README.zh.md#compile-a-workflow)

<a id="ask-the-ai-directly"></a>

## 直接这样跟 AI 说

将提示词复制到 AI（人工智能）对话中，替换为你的研究路径、字段和运行名称。如果当前配置无法调用提示词所需的宿主操作，请联系实例操作人员执行。

### 索引科学数据目录

> 找出 `science/` 下可见的 NetCDF 文件、Zarr 根目录和 GeoParquet 文件。请宿主对每个受支持的数据源调用 `refreshScientific`，再用 `gis_metadata_index.query` 汇总记录。列出数组的变量、维度、坐标范围、时间单位和日历。对 GeoParquet，报告主几何列、CRS、边界、要素数和字段。标明未知项，保持所有数据源只读。

### 起草批处理与图表

> 用 `samples.csv` 起草 `gis-workflow.v2.json` 工作流。按 `dataset`、`split` 和 `slot` 配对，把 `path` 绑定到 `input_path`，给每个样本指定新的输出目录。按样本运行 `gis_format_decode`，指定 `format: geoparquet`，用 `kind: "reduce"` 节点收集已核验的 `value` 结果。使用 `numeric-summary`，设置 `strategyVersion: 2` 和 `valueField: "row_count"`。将其 `chart` 输出连到 `map.statistics.chart` 的 `chart` 输入，标题用「样本要素数」，横纵轴标签用「样本」和「要素数（个）」，将 PNG 输出到 `runs/` 下的新路径。用 `gis.workflow.validate` 校验。通过后，用 `gis.workflow.create` 准备一次运行。向我展示样本数、发现的冲突和输出位置，等我批准后再运行。

### 比较两次运行并导出 CSV

> 找出本会话中已完成的两次季节或参数运行，把第一次作为基线。核对记录中的数据集、数据划分、单位、指标定义和公式版本。只比较同组的已核验值，说明哪些组不可比。引导我在工作流页签下载宿主生成的 `workflow-comparison.csv`。

### 归档已完成的运行

> 为我选定的已完成运行准备 RO-Crate 1.1 ZIP。请宿主操作人员用 `exportResearchRoCrate` 处理已核验的收据和批处理摘要。归档图表和小型表格，记录图、参数和汇总结果，并用已记录的数据标识引用大型数据集。检查归档限制，在核验发布后提供 ZIP 路径和 SHA-256。

<a id="use-the-workbench-and-confirm-the-run"></a>

<a id="run-a-reviewed-graph"></a>

<a id="运行已审批的图"></a>

<a id="approval-revisions-and-recovery"></a>

<a id="审批修订与恢复"></a>

## 界面操作与运行确认

1. **核对清单。** 在 **工作流** 中选择运行，点击 **打开画布**。在 **CSV 草稿清单** 中检查声明的列类型、样本键、输入槽位和引用路径，点击 **校验** 检查草稿。即使宿主已校验结构，画布仍将其标记为 **未核验的本地预览**。画布高亮宿主诊断涉及的行或单元格，另外标记公式样式的单元格，并将其作为文本显示。
2. **保存并批准。** 编辑并校验草稿后，点击 **保存修订**。宿主会重新读取引用的输入并测量当前文件标识，然后保存。在 **待批准的运行摘要** 或 `gis.workflow.approve` 触发的审批卡中，核对工作流图（`graphDigest`）、参数（`paramsDigest`）、资产快照（`assetSnapshotDigest`）和资源预算（`budgetDigest`）。同时核对 `revision` 和 `leaseGeneration`。宿主要求六项值都匹配。任一值变化时，先核对当前运行，再点击 **批准**。
3. **跟踪批处理。** 点击 **运行**。扇出按样本串行处理。节点列表用 `fanOutProgress` 显示成功、复用、跳过和失败的样本数，有运行中、待处理或已中止的样本时也会显示。通过 `reduce` 节点查看等待、就绪、汇总中、完成或停止的状态。打开图表前核对完成数、跳过数、统计值和覆盖范围标记。
4. **比较已核验的运行。** 展开 **跨运行对比**，选择当前会话中的至少两次运行，选择 **基线**，再点击 **生成对比**。查看数值和差值表，对照标为 **不可比** 的组后再解释差异。点击 **下载 CSV** 保存 `workflow-comparison.csv`。宿主给每个单元格加上引号，并在公式样式或含控制字符的文本前加上字面单引号，防止电子表格执行。使用 LiveShare 时，仅会话所有者可对比和导出。

![工作流画布中的科学解码、汇总、图表节点与 CSV 草稿预览](../assets/manual/manual-scientific-csv-draft.png)

![同一会话的运行对比表显示基线、已核验值和差值](../assets/manual/manual-demo-batch-cross-run.webp)

<a id="verify-deliverables-and-scientific-limits"></a>

## 成果核验与科学边界

| 核验项 | 如何核验 |
| --- | --- |
| 索引元数据 | `refreshScientific` 在限额内读取 NetCDF classic 或 NetCDF-4、HDF5 及 Zarr v2 或 v3 的头部和坐标。超出坐标读取预算的范围可能为 `unknown`。对于 `.geoparquet` 或 `.parquet`，宿主检查 GeoParquet 几何元数据，在限额内读取文件尾部以获取表结构、要素数、CRS 和记录的边界，无需扫描要素行。 |
| 内容标识 | 索引记录基于文件状态的发现证据，`sourceHash: null`。工作流审批在 SQLite 写事务之外流式计算 SHA-256，按顺序用 Zarr 成员的路径、字节数和哈希为每个存储计算一个根摘要。默认 512 MiB 上限适用于该批次所有不同输入的总量。如需提高上限，宿主须调高 `content.maxBytes` 并显式启用 `content.allowLargeFiles`。 |
| 汇总与图表 | `numeric-summary` 接受 −10¹⁰⁰ 至 10¹⁰⁰ 的有限数值，输出按键排列的表，以及含计数、最小值、最大值和均值的摘要。版本 2 增加中位数。其 `chart-data` 采用按键排序的前 10,000 个已完成样本绘制箱线图，超出时标记截断。摘要使用全部已完成样本。分享图表前检查数据覆盖范围和中日韩标签的渲染。 |
| 跳过与结果不确定 | 发布前仅可跳过已明确批准的业务错误码 `BUSINESS_DATA_EMPTY`、`BUSINESS_VALIDATION_FAILED`、`BUSINESS_NO_VALID_PIXELS` 和 `BUSINESS_RULE_REJECTED`。宿主须允许该错误码，汇总节点也须接受。样本全部跳过时，批处理默认停止。批准 `allowAllSkipped: true` 后，允许输出空汇总，统计值为 null，且无图表数据。系统和安全故障会停止调度。无法确认的非幂等结果会以 `UNVERIFIED_RESULT` 停止。 |
| 科学内存 | 申请 `ram_mib > 4096` 时，资源代理须没有未结清的租约，并在该租约结清前阻止任何新申请。6 GiB OCI 档需要完整的 6144 MiB。Linux 准入取宿主 `MemAvailable` 和进程所在 cgroup 及其祖先的剩余容量中的最小值，为宿主预留 1 GiB。余量不足会报告 `RAM_HEADROOM`。申请被拒后任务停止，不会自动降档。 |
| RO-Crate 1.1 | 预检限制为每份生成的元数据文档、批处理摘要文件或内联汇总 512 KiB，整个 ZIP 最多 64 个成员（含生成文件）、总计 32 MiB，每个成员最多 8 MiB。核对 `ro-crate-metadata.json`、`receipts/dag-receipts.json`、图表与表格产物，以及外部数据集标识。保留被引用的数据供重跑。归档字节核验确认文件完整性。科学有效性需根据研究设计和质量检查另行判断。[科研导出](../../packages/gis/delivery-export/README.zh.md) |

<a id="recover-from-common-errors"></a>

## 常见报错与快速恢复

| 看到的问题 | 如何恢复 |
| --- | --- |
| 隐藏路径触发 `GIS_METADATA_INDEX:PATH` | 把数据集移到已授权的可见工作区路径，再刷新索引。保留 Zarr 存储内允许的元数据文件。 |
| CSV 冲突、公式样式文本或校验后文件被修改 | 修正高亮的键、列、路径或输出位置，再次校验。确认公式样式的文本是否符合预期。保存修订，让宿主重新测量当前文件，再审批更新后的摘要。如果测量期间文件发生变化导致保存失败，待文件稳定后重试。 |
| 6 GiB 档出现 `RAM_HEADROOM` | 释放内存或提高适用的 cgroup 上限后重试。如需切回标准档，取消设置 `GIS_SCIENTIFIC_MEMORY_TIER_GIB` 并重启宿主。桌面用户必须完全退出整个 Launcher，再从更新后的环境重新启动。常驻 Core 在启动时继承该设置，仅重启单个实例无法刷新。运行前核对预算，宿主不会自动切换档位。 |
| `ALL_REDUCE_ITEMS_SKIPPED` | 核对跳过的错误码并修正输入，确保至少一个样本成功。只有空结果有意义且已移除依赖它的图表渲染时，才允许全部跳过。 |
| RO-Crate 因体积或文件数超限被拒绝 | 查看报出的限制。在用于导出的运行中减少需要归档的图表、表格或报告，或把研究拆成较小的运行。大体积输入保留为外部引用。使用尚未占用的 ZIP 路径重试导出。 |
| 跨运行对比显示 `incompatible` | 核对数据集、数据划分、单位、定义和 `formulaVersion`。如需计算组间差值，统一研究输入与指标口径后重跑。 |
| 批处理暂停或中断 | 在 **工作流** 中检查已保存的运行，条件满足时点击 **继续**。已完成样本的审批输入摘要和已核验的执行证据仍匹配时，宿主复用该样本。如果原路径已有产物，为变更的样本指定新位置。如果宿主报告 `UNVERIFIED_RESULT`，先核对待确认的发布状态。[工作流宿主](../../packages/schedule/schedule/README.zh.md) |
