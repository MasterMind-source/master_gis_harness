---
description: "按会话权限和额度交付可复核的本地 ZIP。"
kind: package-bundle
---

# GIS delivery export

[English](README.md) | 中文

## 概述

启用默认禁用的 Cordis 补丁，装配原生 Tools、工作区文件、fs、Session 持久化与沙箱策略。`workspaceRoot` 绑定当前会话独占、无嵌套的目录。配置[沙箱执行器](../sandbox-runner/README.zh.md)隔离创建 ZIP。`maxSourceBytes` 控制合计来源，`timeoutMs` 控制调用总时限。单件、单次、活动会话及总时限上限分别为 256 MiB、512 MiB、1 GiB 和 120 秒。部署可以收紧额度。

## 目录

- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="dev-note"></a>
## 开发备注

ZIP 收据的 `gis.receipt.v2` 卡片显示源文件和归档字节数。读回检查获准的 ASCII 成员名、大小、CRC 和摘要。打包仅证明字节完整性。

主产物类型必须获得生产者能力表中的 `delivery` 授权。仅通过预览收据校验无法将文件加入 ZIP。

导出 `map.produce_cartography` 的版面时，传入当前会话的调用 ID 和精确路径 `runs/<run>/layout.png`，使用 `single-v1` 模式且不附带其他调用。导出器用收据核验 `production.json` 的原始字节，并固定两个源文件直至发布。仅允许同目录的唯一版面，且须通过大小、SHA-256 和 PNG 文件头校验。ZIP 包含 `map/map.png` 和交付清单。生产清单计入输入限额，不写入 ZIP。

单独导出图表 PNG 时，传入 `map.statistics.chart` 的调用 ID 和 `outputs` 中的精确路径。会话工具要求回读成功且 SHA-256 匹配。源文件摘要不符时返回 `GIS_DELIVERY_SOURCE_CHANGED`，GeoPackage 数据库或文件头无效时返回 `GIS_DELIVERY_GPKG_FORMAT`，其他写入者在发布前创建目标文件时返回 `GIS_DELIVERY_OUTPUT_EXISTS`。

使用 `bundle-typed-v2` 时，提供主文件路径、调用 ID 和同一来源会话的 1 至 7 个不同的 `additionalCallIds`。每个 GeoPackage 或 PNG 的回执都必须声明 CRS。ZIP 按序包含空间数据或地图图片、`report.json` 和 `MANIFEST_SHA256.json`。发布前，独立的只读沙箱进程逐项核验成员及两份 JSON 文档。回执列出 `members` 和 `manifest`。已核验事实中的归档摘要覆盖清单和所有成员字节。

宿主代码调用 `exportEngineeringDelivery(ctx, settings, { session, host, runId, verifyStep, output, signal })`，传入活动会话、工作流服务 `ctx.gisWorkflowDag` 和调度器的 `verifyStepReceipt`。服务按该会话导出已完成运行的回执。导出器校验步骤关联和暂存工作区文件的哈希，在写入 ZIP 前及独立读回后复查运行，再发布到工作区根目录的新 ZIP 文件。返回值包含归档和清单指纹、成员元数据及字节数。

工程 ZIP 将成果数据和统计表放在 `results/`，地图图片、布局和图册放在 `maps/`，统计图生产者输出的图片放在 `charts/`，已记录的质检报告及 `receipt-verification.json` 放在 `reports/`。`manifest.json` 按顺序记录各成员的分类、实测长度与 SHA-256，以及工作流文件的源路径和步骤回执摘要。核验摘要记录运行 ID、DAG 摘要和有序步骤回执的摘要。其他宿主调用方可参阅[回执核验](src/receipt.ts)。

宿主调用 [exportResearchRoCrate](src/ro-crate.ts) 时，传入与工程包相同的 Session、工作流服务和调度器校验器。批处理可调用 `host.exportBatchSummary(session.id, runId)`，用 `workflowBatchSummaryJson` 和 `workflowBatchSummaryCsv` 渲染后，将 `json` 与 `csv` 传入 `batchSummary`。ZIP 包含 `ro-crate-metadata.json` 和 `receipts/dag-receipts.json`。描述文件关联入包图表、汇总表和报告，以及外部数据集、执行步骤和环境指纹。宿主导出的 `dagDefinition` 包含已批准的节点、边、工具和参数。每个操作的 `params` 包含解析后的输入与输出目标。两份文档均脱敏 Manifest 行、内嵌 CSV 表格和复合键中的凭据字段，以及本地绝对路径。历史 DAG 若将凭据列映射到输入槽，受影响的步骤会保留绑定名称并脱敏其值。历史收据缺少 DAG 定义时，归档会整体脱敏各步骤的输入绑定，并根据已校验的输出产物与执行时文件证据描述文件。可选批处理汇总在两种格式中均脱敏凭据维度。导出器对既有步骤收据脱敏时，其摘要仍指向宿主保存的原始收据。

科研包接受 `map.statistics.chart` 输出的 PNG、SVG、PDF，CSV、TSV、JSON 表格，以及轻量 JSON、Markdown 和纯文本报告。重型数据集均以外部引用记录，包括字面量和连边绑定指向的所有科学解码器文件格式。描述文件用 `recorded-at-execution` 标明执行时记录的 SHA-256 和字节数。任一字段缺失时，导出器在获授权的工作区测量文件，核对已有字段，并将结果标记为 `measured-at-export`。目录数据集须提供回执中记录的摘要和大小。

<a id="model-experience"></a>
## 模型体验

### 归档回执

#### 模型看到的内容

调用 `gis.delivery.export` 时，给出带版本的成功 GeoPackage 或地图 PNG 的精确 callId、相对路径和全新 ZIP 文件名。同一 GeoPackage 可附 validationCallId。哈希匹配的 `map.produce` PNG 可单独交付。`map.export_layout` 专题包需同时提供 statisticsCallId 和 styleCallId，导出工具按路径和哈希核对统计、样式回执和共用的分区 GeoPackage。清单记录各成员的来源，包括 `data/zones.gpkg`、`data/zonal-statistics.json` 和 `map/style.json`。结果包含归档和清单摘要、消耗及封装检查。独立 QC 与科学适用性保持未验证。工作台按原生拒绝码选择重试策略。

#### Token 影响

调用追加路径、摘要和计数，包括以 KiB 计的工作进程峰值常驻内存 `usage.workerRssKiB`。归档字节留在工作区。

#### KV Cache 影响

回执追加到会话末尾，保留已有前缀。启用或停用工具会改变请求中的工具列表。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 会话工具使用本地未压缩日志，限 16 MiB、20000 条事件。拒绝未知生产者版本。布局收据要求 PyQGIS 3.44.12-Solothurn。导出工具检查回执中的 CRS 声明和文件头，不认证空间精度。

- ZIP_STORED 成员按 64 KiB 分块。类型化交付最多八项来源，旧模式最多四项。清单限 64 KiB，额外空间限 128 KiB。确认会话后通过独占重命名发布。发布结果不明时暂停导出并先对账。每个活动会话须由单进程管理预留，重启后预留失效。

- 工程包接受 PNG、SVG、PDF、GeoPackage、TIFF、GeoJSON、Parquet、CSV、TSV、JSON、Markdown、纯文本和 XML。来源必须是路径各异的工作区相对路径普通文件。工作进程检查格式结构和归档字节的完整性。格式检查不认证制图精度。工程包最多包含 128 个工作流文件，适用相同的字节及时间配额，清单另限 64 KiB。导出时由宿主提供运行证据，不受会话事件数量和体积限制。

- 科研包最多包含 64 个工作区文件，单件上限 8 MiB，完整 ZIP 上限 32 MiB。描述文件、回执清单及两种可选批处理汇总文件各限 512 KiB。
