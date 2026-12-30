---
description: "编排并审批节点工作流，通过 CSV 批处理比较运行结果，并导出工程 ZIP 与 RO-Crate。"
---

# 计算流程编排、批处理与交付

[English](workflows.md) | 中文

<a id="what-problems-it-solves"></a>

在节点画布上串联空间计算，输入变更后增量重算受影响的节点，再比较已完成的 CSV 批次。交付时用工程 ZIP 打包核验后的成果，用 RO-Crate 保存运行依据。

**手册导读**

- [操作入门](operations.zh.md#set-up-the-workbench)
- [可视化工作室](visualization-studio.zh.md#map-selection-and-visual-review)
- [创造模式](creation-mode.zh.md#author-and-trial-extensions)
- **计算流程** (本页)
- [GeoAI](geoai.zh.md#plan-for-available-hardware)
- [领域计算速查](domain-recipes.zh.md#vector-and-spatial-sql)

**目录**

- [前提与整合包](#prerequisites-and-packs)
- [节点画布、四摘要审批与增量重算](#use-the-workbench-and-confirm-the-run)
- [CSV 多维批处理与跨运行对比](#run-a-table-driven-batch)
- [工程归档与 RO-Crate 交付](#deliver-engineering-and-ro-crate)
- [独立图表交付](#deliver-a-standalone-chart)
- [故障排查](#recover-from-common-errors)
- [运行边界与进阶导读](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## 前提与整合包

整合包组合自动包含提供节点工作流和交付功能的 `gis-pack-foundation.dspack`。由操作员登记输入并批准输出路径。内置科学解码要求使用 `L1_OCI` 和预构建的本地 `gis-oci-sci:v9` 镜像。显式选择 Native（Bubblewrap）时返回 `SCIENTIFIC_OCI_REQUIRED`。本地 Python 算子和自定义编解码器须在单独授权的实例启用 `gis-pack-geoai-dev.dspack`。使用签名 QGIS Processing 脚本或模型时再启用 `gis-pack-qgis.dspack`。[整合包启用](operations.zh.md#activate-domain-tools)

两步工作流示例使用行政区 GeoParquet。四流域批处理须登记岷江子流域 GeoPackage、哥白尼 DEM 和每个流域一份带质量标记的 HDF5 子集。[科学格式导入](domain-recipes.zh.md#scientific-formats) · [本地扩展编写、试跑与挂载](creation-mode.zh.md#author-and-trial-extensions)

<a id="use-the-workbench-and-confirm-the-run"></a>

## 节点画布、四摘要审批与增量重算

1. **DAG 连接。** 在 ComfyUI 风格的节点画布上，将输出接到下游节点的输入，登记并固定源输入。两步 DAG 的第一个节点复制行政区 GeoParquet。第二个节点重新读取第一份副本，再写出第二份副本。使用本地扩展时，挂载已批准的修订并在工作流中固定该版本。[扩展审批与启用](creation-mode.zh.md#approve-and-activate-extensions)
2. **四摘要审批。** 核对流程图与依赖（`graphDigest`）、输入与参数（`paramsDigest`）、锁定资产（`assetSnapshotDigest`）和资源预算（`budgetDigest`），再检查运行修订号和执行租约代次，选择**允许一次**。任何绑定项变化后均须重新审批。即使已有监控信息与回执，运行仍须审批。
3. **执行与读回。** 在**工作流**跟踪运行，通过单节点回执和输出定位故障，并将两份副本与源文件对比。

**工作流面板。** 宿主提供 `displayReason` 时，工作流面板（`WorkflowPane`）用当前语言显示审批原因和任务影响。审批卡列出六个核对项，即运行修订号、执行租约代次和四项可复制摘要。运行中查看排队状态、当前节点、已完成节点数及宿主报告的阻断项。批处理节点在有可用数据时显示样本进度。

**对话中的 GIS 工具卡。** 按结果内容，`GisToolCard` 可直接打开支持预览的成果、跳转到关联工作流、查看推荐整合包，或将建议插入为可编辑草稿。已有草稿内容时，建议文本不会覆盖它。阶段、耗时和阻断项来自工具回执中可用的字段。利用这些状态及节点回执判断应等待、修正参数，还是处理策略或宿主问题。

**部署身份绑定。** SQLite 在现有的 `approval_id TEXT` 列中保存 `deployment-v1:<sha256>:<uuid>`（`SCHEMA_VERSION = 4`）。审批继续绑定四项工作流摘要。审批 ID 中的 SHA-256 绑定整合包修订、配置包版本和发行摘要。从源码运行 CLI 时，会在启动时根据检出的文件确定性地生成发行摘要。记录审批、恢复租约、将审批沿用到新修订或执行工作流时，宿主均拒绝过期或不匹配的部署绑定。

> 为行政区 GeoParquet 建一个两步工作流，先完整复制，再从第一份副本读入并另存。提交前请展示已保存的工作流供我审批。

**预期结果。** 两个节点均记录完整回执，两份副本保留全部字段与行政区几何。

**参数编辑。** 画布根据可选的 `ports[].parameterFields` 元数据，为标量和枚举选项显示表单控件。复杂结构仍可在 JSON 编辑器中修改。字段描述可声明 `name`、`type`、`enum`、`const`、`description`、`default`、`required`、`wired`、`frozen` 和 `constraints`。

已连线和已冻结的字段保持锁定。扩展绑定锁定 `snapshot_id`、`expected_manifest_sha256` 和扩展 ID，QGIS 绑定还锁定 `algorithmId`。

**运行监控。** 面板按 `refreshIntervalMs` 轮询 `gisWorkflowDag/getRunSummary(sessionId, runId)`，间隔为 1–2,147,483,647 毫秒的整数，默认 2,000 毫秒。轻量响应包含运行状态、四项审批摘要、`fence`（`expectedRevision` 和 `expectedLeaseGeneration`）、`version`、各节点状态、`attempt`、`verified`、可选的 `fanOutProgress` 及 `queued`。面板在首次加载或 `version`、`queued`、当前 `listRuns` 条目中任一项变化时调用 `getRunSnapshot`。

**节点证据。** 在**工作流**中选择节点，即可分项查看状态、尝试次数、已核验事实、回执和输出制品。展开**原始 JSON**可查看字段详情。API `gisWorkflowDag/listNodeEvidence(sessionId, runId, nodeId, page?)` 接受非负整数 `offset`（默认 0）、1–100 的 `limit`（默认 25），以及 `current`（默认）或 `history` 作为 `scope`。历史按 `executionSeq` 降序排列，排除当前已完成的检查点。

每条记录可包含 `itemKey`、`executionSeq`、`revision`、`receiptDigest`、`outputPorts`、`outputsDigest`、`verifiedFactsDigest`、`verifiedFacts` 和 `outputArtifacts`。证据 `status` 可为 `current`、`historical`、`incomplete` 或 `verification_failed`。步骤状态另记为 `published` 或 `completed`。在 LiveShare 中，两项监控 RPC 均为 `owner-only`，仅会话所有者可调用。

**已核验的原生事实。** 内置原生事实提取器计算节点证据中以 `verifiedFacts` 提供的事实，步骤回执通过 `metadata.verifiedFactsDigest` 绑定这些事实。对 `dataset.schema_validate`，提取器计算 `checkedFeatures` 和 `validationPassed`，并将其绑定到 `source.path` 与 `source.sha256`。执行完成时，`validationPassed` 仍可为 `false`。

原生 `vector.buffer` 的读回、操作、几何有效性、要素数量和字段模式检查全部通过后，内置提取器计算 `featureCount` 与 `areaM2`，并将其绑定到输入、输出路径及摘要。这些事实仅适用于通过核验的原生操作。自定义 QGIS 脚本须单独检查输出。

修改输入后，即使只改动一个 DEM 像元，也要刷新草稿并重新审批更新后的摘要。增量重算会重新运行受影响节点及其下游依赖节点。未受影响的节点可复用有有效回执的成果。在新运行中核对复用与重算的节点回执。[工作台审批卡](operations.zh.md#use-the-workbench-and-review-approvals)

<a id="run-a-table-driven-batch"></a>

## CSV 多维批处理与跨运行对比

1. **批处理 CSV 表。** 每个样本占一行，由带类型的 `keyFields` 组合唯一标识，例如产品、年份和区域或站点。各源表对应的键字段类型须一致。文件列必须用 `path`，已登记的资源 ID 用 `resource`。声明输出位置。四流域对比固定流域、格网与质量规则，分别运行 900 米和 1,500 米阈值。
2. **审批与扇出汇总。** 为每次修订申请审批。扇出逐行独立执行，支持暂停、断点续跑与失败跳过。汇总节点聚合已核验的行级成果。接纳复用行之前先核对回执。
3. **基线与导出。** 跨运行对比要求输入、划分、单位和指标定义一致。比较批次级 `metricFacts` 时，键必须包含 `dataset` 和 `split`，且两者均为非空字符串。阈值实验仅改变待检验的阈值。在**工作流 → 跨运行对比**中选择同一会话中已完成的运行及基线。检查完成、复用、跳过和失败行数，再按匹配键对比。导出前确认所选运行与基线，导出后将 CSV 与报告核对。

> 比较四个流域在 900 米和 1,500 米阈值下的运行结果，按流域列出保留像元数并标出状态差异。

**预期结果。** 对比表按流域标识对齐，呈现各阈值下的保留像元数与行状态。

草稿预览保留 CSV 的前 `N` 行，其中可能已有异常行。`N` 可设为 1–50，未设置或设置无效时取 8。预览还保留后续的所有异常行、含类似公式值的行或由宿主诊断定位的行。执行扇出另由 `budget.maxFanOutItems` 限制。

批处理在匹配前按字段类型规范化复合 `keyFields`。同一来源出现重复键时，返回 `DUPLICATE_BATCH_KEY` 并标出发生冲突的两行，供用户修正。

| 指标 | 含义 | 判读方法 |
| --- | --- | --- |
| 保留像元数 | 同时通过质量与阈值筛选的有限像元数。 | 在同一流域、同一格网上对比以衡量阈值影响。 |
| 平均保留像元数 | 纳入汇总各流域的保留像元均值。 | 解读差值前先确认两次汇总包含相同流域。 |
| 完成 / 复用 / 跳过 / 失败 | 行级结果计数。 | 检查跳过与失败行缺口，将复用行等同新运行前先核对回执。 |

![批处理运行、对比表和两个交付归档](../assets/showcase/batch-run-comparison.webp)

<a id="deliver-engineering-and-ro-crate"></a>

## 工程归档与 RO-Crate 交付

1. **双出口导出。** 从已核验运行记录同时导出工程 ZIP 与 RO-Crate 1.1 科研复现包（对比交付时附上汇总表）。
2. **工程归档核对。** 重开成果文件，逐项核对 `manifest.json` 摘要与工作流回执。
3. **RO-Crate 核对。** 检查表格、工作流回执及 `ro-crate-metadata.json` 对输入与步骤的引用，大型外部数据集另行保存可访问副本。

> 找到这些运行的工程归档和 RO-Crate，列出文件位置及各自包含的成果或运行记录。

**预期结果。** 工程归档包含可直接使用的核验成果，RO-Crate 完整保留数据、参数与回执溯源链。

![批处理对比摘要及交付归档位置](../assets/manual/batch-research-delivery.png)

<a id="deliver-a-standalone-chart"></a>

## 独立图表交付

使用 `map.statistics.chart` 生成 PNG。在同一会话中，将已完成的调用 ID、`outputs` 中的准确 PNG 路径和新的 ZIP 路径传给 [delivery-export](../../packages/gis/delivery-export/README.zh.md#dev-note) 提供的 `gis.delivery.export`。导出工具核对回读成功且当前 SHA-256 一致后，将 PNG 作为非空间成果打包。图表无需 CRS。

科学图表在选定渲染环境内检查标签字形。若 OCI 镜像缺少所需的中日韩字体，渲染返回 `CHART_FONT_REQUIRED`，且不发布成果文件。请改用具备对应字体的获准渲染环境，或使用受支持且含义等价的标签，并在报告中保留原文。

<a id="recover-from-common-errors"></a>

## 故障排查

v2 草稿或冻结的 v1 导入返回 `INVALID_WORKFLOW` 时，请逐条查看 `diagnostic.issues`。`nodes.0.kind` 或 `steps.0.tool` 等字段路径的序号从零开始。报告仅使用已知模式字段和固定提示，不回显任意键名或值。没有字段的条目提供文档级指导，例如提供 JSON 对象，或在 v1 中为每步使用唯一的 `callId`，并在至少一步的参数中包含 `$sample`。

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| `DUPLICATE_BATCH_KEY` | 同一来源两行的规范化键相同。 | 查看标出的两行，修正键，保存新修订并重新审批。 |
| `UNMATCHED_BATCH_KEY` 或 `OUTPUT_PATH_CONFLICT` | 复合键在来源之间无法匹配，或多行解析到冲突的输出路径。 | 对齐带类型的键，为各行分配不同的输出路径。 |
| `INVALID_BATCH_CSV`、`MISSING_BATCH_FIELD`、`INVALID_BATCH_FIELD` 或 `MISSING_WORKSPACE_FILE` | CSV、必需列或值、工作区文件引用未通过检查。 | 检查标出的行，修正 CSV 或字段值，补回缺失的工作区文件。 |
| `gis-workflow/refused`，细码 `INVALID_STEP_RECEIPT` | 当前步骤回执未通过核验。 | 复用成果前检查受影响的节点和输出文件。 |
| `gis-workflow/refused`，细码 `RUN_NOT_FOUND` 或 `NODE_NOT_READY` | 当前会话无法访问该运行，或请求的节点不可用。 | 在当前会话中选择可访问的运行并核对节点列表。 |
| `POLICY_DENIED` 且 `reason: policy-never` | 策略禁止发起审批。 | 停止重试。等待用户切换到 `workspace-write / ask` 后再申请单次批准。 |
| 编辑或切换整合包后审批失效 | 修订号、四项绑定摘要之一或部署身份发生变化。 | 切换导致部署身份变化时，即使四项摘要均相同，也要保存新修订。核对保存的修订，重新审批后在**工作流**启动。 |
| 批处理已暂停 | 操作员手动暂停运行。 | 点击**继续**，核对新完成与复用行回执。 |
| 部分行完成但整次运行失败 | 图表等下游步骤失败或被拒。 | 检查已完成行回执并修复失败下游节点。 |
| 审批或对比已过期 | 输入或运行修订发生变化。 | 核对变更输入、重新审批并重新生成对比后再导出 CSV。[审批恢复](operations.zh.md#recover-from-common-errors) |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

- **工作流存储。** SQLite 工作流存储使用 `SCHEMA_VERSION = 4`。
- **归档完整性。** 工程 ZIP 与 RO-Crate 用于核对文件摘要、回执和输入引用。成果是否适用于预定科研用途须独立评估。参见[科学格式限制](domain-recipes.zh.md#honest-boundaries-and-advanced-tips)。
- **执行信任。** 发布者发行版、开发测试整合包和本地扩展使用独立 Ed25519 密钥。GPU 训练使用获准的固定训练器。参见[本地扩展密钥](creation-mode.zh.md#isolated-dev-keys)和 [GeoAI 训练](geoai.zh.md#prepare-data-and-train)。
- **成果审阅。** 按[数据预检与坐标转换](operations.zh.md#data-preflight-and-reprojection)的要求核查空间成果，再到[可视化工作室](visualization-studio.zh.md#map-selection-and-visual-review)检查选区和渲染地图。
