---
description: "校验 GIS 计划、比较修订，并在空闲会话中执行经审阅的工作流节点。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-planning

[English](README.md) | 中文

## 概述

校验 GIS 计划、比较修订，并在空闲会话中执行经审阅的工作流节点。

## 目录

- [用法](#usage)
- [准备计划](#prepare-a-plan)
- [比较修订](#compare-revisions)
- [编译工作流](#compile-a-workflow)
- [观察与修正执行](#observe-and-correct-execution)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

GPU 训练须由单独授权的宿主 `approvedTrainer` 执行。即使取得开发授权，也禁止运行自由 GPU 脚本。

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

A trusted Host consumer can validate a versioned GIS plan and compute which steps need reconsideration after a change. The optional bundle starts disabled. It uses the native Agent and Tool services.

发现结果为 `unavailable` 时，`planCapabilityGap` 返回 `refuse-creation-mode`，并保留该状态和原因。

<a id="prepare-a-plan"></a>
## 准备计划

Call `ctx.gisAgentPlanning.prepare(agent, toolSet, draft, signal)` with the actual live Agent and native step admission. A version 1 draft contains a plan ID, goal, up to 64 versioned artifact references and up to 32 steps. Each step identifies a native tool and its declaration hash, optional declared dependencies, typed bindings, explicit scalar literals, typed outputs and a receipt Schema with QC requirements. Use `planningToolSchemaSha256` with a native declaration to calculate the tool hash. Every numeric literal specifies a unit, including `unitless` when appropriate.

A binding names a declared string parameter and refers to either a versioned artifact or a typed output of another step. Output references imply dependencies. The service checks missing references, duplicate IDs, type mismatches and cycles. It checks admitted native tool declarations for required parameters and literal compatibility. Omitted step admission, unavailable tools, declaration drift and argument mismatches yield blockers, which propagate to their dependent steps. `READY_FOR_AGENT` records structural review for that call. Tool execution and authorization remain with the native Host.

<a id="compare-revisions"></a>
## 比较修订

Call `compare(agent, previous, next, expectedPreviousRevision, signal)` with both complete drafts and the earlier revision digest. The service rejects a stale digest or different plan ID. It returns added and removed steps, changed roots, transitively invalidated existing steps and structurally preserved steps. An input digest change reaches only its consumers and descendants. A goal change affects every surviving step. Re-run `prepare` against current native step admission before using a revised plan.

The integration layer retains the digest returned by `evidenceRevision` separately from its artifact manifest. Pass both revisions, branch, session and verified step receipts to `compareEvidence`. Bind tool and runtime versions, schema, parameter and QC fingerprints and output hashes to each step. Missing or untrusted evidence invalidates producers and descendants. Verified replacements invalidate prior consumers. Always repeat admission and permission checks before reuse.

<a id="compile-a-workflow"></a>
## 编译工作流

编译前用 `parseWorkflowV2` 检查解码后的 JSON，收集模式校验错误。报告的 `issues` 提供白名单字段路径，以及对应字段或文档根级的固定提示。存在可定位字段时，`location.field` 指向其中第一项。

将解码后的 `gis-workflow.v2.json` 传入 `compileGisWorkflowV2`。编译结果包含拓扑顺序、已解析端口、节点指纹和四项审批摘要。编译失败时抛出 `WorkflowValidationError`，包含诊断代码及可用的节点、端口或连线标识。`gis.asset.activate` 节点须固定 `assetSnapshotDigest`，并将已安装资产包的 64 位小写十六进制 SHA-256 摘要 `packDigest` 填入 `params.selector`。使用版本号会触发 `PACK_DIGEST_REQUIRED`。宿主负责工具的实时准入，并核验实际输入和输出是否符合空间声明。

规划插件的 `extensions.storeRoot` 和 `extensions.publicKeyPath` 应与原生扩展工具使用相同的存储路径和公钥。编译器也接受 `extensions` 选项。缺省字段从 `GIS_EXTENSION_STORE_ROOT` 和 `GIS_EXTENSION_PUBLIC_KEY_PATH` 读取。编译器解析已启用的签名算子或编解码器，并校验其参数模式和解码选择条件。显式指定 `snapshot_id` 时须同时提供 `expected_manifest_sha256`。请保留编译结果中的 `workflow`，供审阅和执行使用。它包含已验证的 `extensionBinding` 和固定的原生工具参数，两者均计入审批摘要。绑定类型与工具要求不符时，编译器在核对清单摘要前报告 `EXTENSION_WRONG_KIND`。执行桥接层在派发前重新校验签名和载荷。

`gis_format_decode.input_path` 接收工作区文件路径或文件引用。连接此端口时须显式设置 `params.format`。`geoparquet` 等内置格式由原生离线解码器处理。工作流从文件引用中取出工作区相对路径传给解码器。选择签名解码扩展时仍须绑定快照。`gis_extension_run_operator.inputs` 接收按别名组织的工作区文件 JSON 映射，可使用表驱动 JSON 扇出的槽位。将单个工作区文件连到 `input` 时，文件绑定到 `source`。两个工具的标量调用均支持字面量参数。`result` 端口提供完整原生结果，`value` 提供解码或算子结果。`files` 提供已发布文件引用，`artifact_ref` 要求恰好有一个已发布文件。`receipt_ref` 携带执行回执摘要。扩展调用还会附上签名快照标识。

跨批次比较时，将非空字符串列 `dataset` 和 `split` 与样本标识一起纳入审批键。工作流从该键取得 `scope` 为 `batch` 的 `metricFacts` 条目的分组信息，按 `sourceField` 读取已签名扩展的结果。数值汇总的 `valueField` 可用 `valid_pixels` 表示 CF 质量掩膜保留的像元数，或用 `n` 表示匹配观测数。缺少标签或父指标混杂时，汇总结果不可比较。

结构节点通过 `params.dataType` 声明数据类型。输入节点开放 `output`，输出节点接收 `input`，扇出节点在 `input` 接收同类型集合，在 `output` 开放元素类型。每个空间输入都需声明受支持的 EPSG 标识及坐标单位，包括未连线的数据源。经审阅的工具契约定义输入参数、输出和必需绑定。`vector.reproject` 的工作流契约接收 EPSG:4326 输入，并从 `targetCrs` 解析投影输出的 CRS。具体字段和端口连线参见[工作流示例](tests/fixtures/gis-workflow.v2.json)。

表格预检使用集合输入节点的 `params.batch`。[清单示例](tests/workflow-batch.test.mjs)声明了 `keyFields`、以来源名称为键的 `sources` 对象和可选的 `outputs` 映射。每个数据源提供内联 `csv` 文本或对象行 `rows`，在 `columns` 中将必填列声明为 `string`、`integer`、`year`、`number`、`path` 或 `resource`，再用 `inputs` 将槽位映射到路径列或资源列。各源的键类型须一致，每个键在每个源中恰好出现一次。`{product}/{year}/{region}_ndvi.tif` 等输出模板可用 `{source.field}` 区分同名字段。缺值、未知字段、不安全的路径和工作流内重复的输出目标都会导致编译失败。`keyFields`、`inputs` 映射和 `outputs` 模板均禁止引用凭据列。未被引用的凭据列可以留在源表中。

文件端口和算子文件映射的每一项都要求使用 `path` 列。已注册的资源标识符使用 `resource` 列。来源映射引用未声明的列或其他类型的列时，编译报告 `MISSING_REQUIRED_INPUT` 并提示如何声明该列。`path` 或 `resource` 绑定与目标端口类型不符时报 `TYPE_MISMATCH`。批次审批拒绝单独的 `.shp` 路径，因为主文件摘要不涵盖伴生文件。

输入节点计划通过 `batch.slots` 和 `batch.samples` 提供编译结果。每个样本包含规范 JSON 键 `itemKey`、按源组织的类型化字段 `fields`、已绑定的 `inputs`、已渲染的 `outputs`，以及根据键、字段、槽位和输入计算的 `inputDigest`。预检不读取工作区文件，也不派发样本。样本按规范 JSON 键的 Unicode 码位顺序排列。

审批前，`resolveWorkflowContent(paths, options)` 在授权的 `workspaceRoot` 下逐个流式读取去重后的文件。可选的 `discovery` 记录用于检查新鲜度。Zarr 目录将成员按 JavaScript 字符串顺序排列，路径使用正斜杠，对 `[relativePath, sizeBytes, sha256]` 元组列表的紧凑 UTF-8 JSON 计算一个 SHA-256。宿主将根摘要写入 `params.batch.content`，每个样本的摘要包含自身的路径记录。累计读取上限默认为 512 MiB，提高上限须同时设置 `maxBytes` 和 `allowLargeFiles: true`。取消、超时、路径不安全或输入变化都会中止测量。

[制图声明](src/workflow-cartography.json) 定义地图、Studio、布局桥和 QGIS Processing 端口。Processing 按 `algorithmId` 选择输入及输出类型，重投影配方从 `parameters.TARGET_CRS` 读取输出 CRS。统计图表可将分区统计报告或工作区产物引用绑定到 `sourcePath`。在 `params.source` 中填写选择器和字段映射。派发时将绑定路径及已有的 SHA-256 摘要传给渲染器。输出节点可指定制图文件供宿主交付。

将同一工作流的两个修订传给 `computeDirtyNodes`。比较工具契约版本时，保留较早修订的编译结果。移动画布节点会保留审批摘要和节点指纹。资产快照变更会使绑定该快照的所有节点失效。较早修订无法编译时，比较两个修订需要宿主提供已验证的完成指纹。新修订必须通过编译。宿主提供完成指纹时，缺失或不匹配的指纹也会使节点及其所有后继节点失效。

宿主调用 `ctx.gisAgentPlanning.executeWorkflowNode(agent, { compiled, nodeId, runId, bindings }, signal)` 执行一个已启用的工具节点。`bindings` 仅提供每条入边对应的目标端口值，无入边时可省略。执行前会重新核对内置声明和指纹。仅由补充声明编译的工具不能执行。可选回调 `onInputSnapshot` 接收从 Session 工作区冻结的每个输入文件的相对路径、SHA-256 和字节数。

交互轮次或维护任务占用会话时，调用以 `SESSION_BUSY` 拒绝。桥接层在 `runMaintenance` 中使用当前会话的工具集，要求插件准入和工作台授权。原生调用通过 `exec.toolSet.gisWorkflow` 接收快照摘要、资源类别和预算。取消后，已启动的调用结束才会释放会话。失败后需要核查可能已产生的副作用。

`extractVerifiedFacts(result, context)` 按 `toolName`、`sessionId` 和 `callId` 核验两种结果表示。相同事实合并来源，矛盾时抛出 `CONFLICTING_VERIFIED_FACTS`。证据缺失或无效时返回 `verified: false` 和诊断。产物摘要来自生产者回执，复用前仍须核验文件。Cordis 宿主日志 `gis.workflow.node` 记录节点标识、耗时、状态、回执摘要和事实，不保存原始参数或返回值。日志会遮盖事实标签中的私有路径和凭据。日志保留期由宿主导出器决定。

`vector.reproject` 的渲染回执可以省略 PROJ 数据库元数据行。两种结果都提供这些行时，内容必须一致。工作流核对回执中的输出是否与获批位置一致，并向下游节点传递会话内的相对路径。

GIS Web 配置将 `@deepseek-ai/dsh-gis-agent-planning/workflow-dag` 与[工作流宿主](../../schedule/schedule/README.zh.md)一同挂载。九个 `gis.workflow.*` 工具以 `gis.receipt.v2` 返回状态和验证事实。创建、校验和修订工具说明了 `gis-workflow.v2` 的必填字段与端口连接方式。审批会请会话操作者确认四项已审阅摘要。会话空闲后开始执行。

默认工作流查找使用经过审计的包声明。缺少声明时编译失败，可信调用方可以显式提供补充语义。投影栅格可声明 NDVI 等无量纲像元值。已启用节点的线程需求超过工作流预算时，编译返回 `BUDGET_EXCEEDED`。宿主可核验嵌套的原生事实卡，并在摘要缺少必要证据时读取会话工作区中有大小上限的独立回读文件。

<a id="observe-and-correct-execution"></a>
## 观察与修正执行

Call `observe` with the dispatched tool identity, settled native result, step ID and plan revision. The Host associates calls with steps and keeps the resulting execution-local observations. A completed observation carries the canonical receipt. A failed or cancelled observation carries the native error identity and a retry policy resolved from its code. Unknown codes stop automatic retry.

Call `replan` with a recorded `correct-input` failure and a corrected draft. The correction must change the failed step or its input revision without changing other roots or adding or removing steps. The comparison returns the exact downstream invalidation set. The Host must recheck admission with `prepare` and independently review preserved evidence before dispatching corrected work.

<a id="dev-note"></a>
## 开发备注

`/workflow-types` 为客户端和 Remote 消费方提供工作流定义、审批摘要和节点复用判定。该入口的导入独立于宿主编译器和沙箱。

<a id="model-experience"></a>
## 模型体验

### Host planning

#### 模型可见内容

The package exposes a Host service. A trusted consumer may choose how to present the plan.

#### 令牌影响

The validation and revision comparison run locally.

#### KV 缓存影响

挂载可选工作流插件会将其工具声明加入模型请求。单独挂载规划服务不添加提示词。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 调用方负责维护符号化的产物绑定，声明通过校验不能证明文件内容有效。
