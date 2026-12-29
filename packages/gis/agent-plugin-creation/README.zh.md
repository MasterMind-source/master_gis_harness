---
description: "评估现有 GIS 工具能否复用，离线试跑新扩展，并在人工确认后签名和启用。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-plugin-creation

[English](README.md) | 中文

## 概述

评估现有 GIS 工具能否复用，离线试跑新扩展，并在人工确认后签名和启用。

## 目录

- [用法](#usage)
- [审查能力](#review-a-capability)
- [管理扩展发布](#manage-extension-releases)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

宿主可审查现有能力，也可管理已验证的扩展发布。

受信任的宿主可判断现有 GIS 工具是否符合请求，也可生成带版本的规格供审核。此可选功能包默认停用，使用原生 Agent 和 Tool 服务。

<a id="review-a-capability"></a>
## 审查能力

调用 `ctx.gisAgentPluginCreation.propose(agent, toolSet, brief, review, signal)` 时，传入当前 Agent 和该步骤实际准入的工具集。版本 1 的请求指定能力和可选候选规格。宿主提供对应会话和能力的版本 1 审核记录，包含范围明确的检索证据、已核查的能力评估和已占用的标识。证据包含标识、类型和 SHA-256。调用方提供前须核实真实性与授权。

合适的工具仍处于准入状态，且原生声明摘要与审核记录一致时，服务返回 `REUSE_RECOMMENDED`。用 `creationToolSchemaSha256` 计算该摘要。合适的工具不可用或适用性待确认时，服务返回 `BLOCKED`。申请新规格须审核检索覆盖范围并引用检索证据。

提交审核的候选规格须提供拟用标识、未占用的工具名、以对象为根且大小受限的输入输出 JSON Schema、坐标和 NoData 策略、单位、许可依据、资源上限、依赖和质检项。Schema 采用 DSH 原生子集。请求须包含源数据完整性、失败场景和结果回读检查。依赖其他 GIS 插件或标识冲突会阻止提案。规格通过初审后会记录只读源数据访问、独占输出和必需的回执，状态为 `REVIEW_REQUIRED`。

<a id="manage-extension-releases"></a>
## 管理扩展发布

只有获授权的开发工作台才会绑定 `gisExtensionAuthoring`。启动器通过 `devExtensions` 提供私有根目录、签名目录、固定指纹、撤销日志和检查点路径，以及执行和发现共用的 `extensions` 公共配置。见[宿主配置参考](../../../docs/config-catalog.zh.md#deepseek-aidsh-gis-agent-plugin-creation)。缺少配置时工具不可用。单用户宿主核验属主和权限后，以操作系统用户 ID 标记审核人。多人共用同一账号时无法区分个人。

`gis_extension_author` 在工作区外暂存一个候选扩展，离线试跑后申请签名并启用。每次审批绑定审核人、会话、当前轮次、调用、操作以及确切的候选扩展或选中快照。只有 `allowed-once` 允许变更。宿主只消费一次原始试跑凭据，在签名、发布和切换前复核授权、回执、描述符、载荷和密钥指纹。取消、卸载、拒绝或超时都会清理暂存目录。扩展创作遇到终止性拒绝时，本轮的修复额度即告耗尽。可选宿主配置 `authoringTimeoutMs` 默认为 180000，取值范围为 1–300000 毫秒。Processing 试跑需要宿主用 `GIS_QGIS_PROCESSING_SHA256` 固定可执行文件摘要。

工具返回 `APPROVAL_REJECTED` 且 `denial.reason: policy-never` 时，停止重试。等待用户切换到 `workspace-write / ask` 后再申请单次批准。工具会提供中英文指导。

用 `gis_extension_manage` 的 `status` 查看选中的签名快照，包括已停用或撤销的快照。执行 `setEnabled`、`rollback`、`revoke` 或 `uninstall` 时，将其 `snapshot_id` 作为 `expectedSnapshotId` 传入。宿主在写锁内核对选中快照，撤销记录也在锁内追加。撤销将永久阻止该快照执行。安装成功返回 `published`，新会话即可发现扩展。`inactive` 表示快照已发布，但未切换选中记录。遇到 `PUBLICATION_UNKNOWN` 须停止变更，先核对选中记录和撤销检查点。清理同时失败时保留该状态，并报告 `cleanupFailed: true`。

候选扩展通过 `runExtensionTrial` 后，由宿主核实审核人的身份。调用 `confirmAndMountExtension`，传入原始回执、候选载荷和包含 `confirmed: true`、非空 `approvedBy` 及可选 `approvalNote` 的决定。宿主重新核对文件并用本地 Ed25519 密钥签名。选中的快照对后续解析立即生效。设置 `enabled: false` 可选中快照并保持停用。

在 `ExtensionSnapshotStore` 上调用 `setEnabled(id, enabled)` 切换启用状态。用 `rollback(id)` 恢复最近的前序快照，或用 `rollback(id, snapshotId)` 恢复历史中指定的快照。回滚会重新核验目标签名与文件、保留启用状态，并从历史中移除恢复的条目及更新的条目。调用 `uninstall(id, expectedSnapshotId)` 移除选中记录和回滚历史。传入当前的 `snapshot_id`。存储在写锁内核对选中记录，并以 `INVALID_ACTIVE` 拒绝缺失或过期的快照 ID。已发布的快照仍可通过此前固定的 ID 读取。

用 `exportExtensionBundle` 将已核验的快照导出到新目录。目录包含 `manifest.json`、`signature.json`、`payload/` 和 `public_key.pem`。签名记录导出者公钥指纹。导出仅使用公开数据。

向 `importExternalExtensionBundle` 提供样本参数和输入，在 `requestApproval` 中将 `trial` 和 `bundleIdentity` 提交人工审核。宿主先核验文件清单及随附签名，再在私有暂存区完成契约校验、Python AST 审计和真实离线试跑。只有试跑通过且获得明确确认，宿主才用本地密钥重签并选中快照。省略签名和公钥表示无签名导入，两者必须同时提供或同时省略。新审批记录会保存来源快照 ID、清单摘要及公钥指纹，供审核人判断来源。导入发行包或测试包时须通过 `sourceTrust` 指定信任域和独立撤销日志。宿主在恢复审批、签发、发布和选中前复核原始签名和最新来源撤销状态。

<a id="dev-note"></a>
## 开发备注

宿主独立授权后，调用 `ctx.gisAgentPluginCreation.scaffold(agent, toolSet, brief, review, authorizedRevision, signal)` 复核当前准入和获批版本。宿主也可直接向 `scaffoldPlugin` 提供已批准的 `canonicalId` 和 `reviewDigest`。私有 `gis-candidate-*` 包含清单和固定的指纹计算程序。`trialPlugin(files)` 只核对沙箱输入输出声明，不加载候选程序。`auditPlugin(files)` 将试运行和策略检查结果绑定到完整 UTF-8 文件树。各步骤返回宿主专用的 `gis.receipt.v2`。

在私有目录用 `RevocationStore.initialize(path, authorityPublicKey)` 创建单写者日志，独立保存返回的检查点。用 `new RevocationStore(path, authorityPublicKey, checkpoint)` 打开日志，使用调用方持有的 Ed25519 密钥对象。`signPlugin(files, audit, releaseId, privateKey, store)` 复核审计通过的文件。每次使用前，将宿主当前启用的快照 ID 传给 `verifyPlugin(release, pinnedPublicKey, store, { mode: 'execution', activeSnapshotId })`，仅将返回的不可变文件交给沙箱。

用 `store.revoke({ by, value }, authorityPrivateKey)` 按 `trustDomain`、`snapshotId`、`pluginDigest`、`keyFingerprint` 或 `releaseId` 撤销并另存新检查点。读取旧检查点、丢失记录、签名无效或命中撤销记录时均拒绝验证。遇到读写失败须停止使用，核对日志和可信检查点后再打开。将日志父目录下的 `.gis-revocation-pins` 置于独立保护的存储中，恢复日志备份时保留最新记录。

<a id="offline-extension-trials"></a>
### 离线扩展试跑

使用不含审批信息和快照 ID 的未签名 `ExtensionCandidate` 调用 `await runExtensionTrial({ source, descriptor, params, inputs, signal })` 或 `await trialPlugin(request)`。宿主选择载荷目录，可用文件名到字符串或 Buffer 的映射提供样本。描述符的 `schema` 校验参数，可选的 `contract.output_schema` 校验返回值，两者均采用 DSH 支持的对象模式子集。旧版 `trialPlugin(files)` 仅预检固定模板，不能授权扩展。

`auditExtension(source, descriptor, signal)` 校验候选，并通过隔离的宿主 Python AST 解析器检查所有 Python 源文件。元数据无效或文件不安全时拒绝处理。`StaticAuditResult.findings` 最多记录 128 条发现，包含规则、严重性、相对路径、从 1 开始的行号及说明。发现安全问题或审计报告截断时必须停止。取消时先终止 Python 审计，再由宿主删除私有副本。试跑会对按摘要复制的私有副本重新审计，通过后使用新生成的内存 Ed25519 密钥为副本签名。运行器验签后仅将载荷只读挂载到 `/extension`。Linux 下 `cpu` 默认使用离线 bwrap，`sci` 使用固定摘要的本地 `gis-oci-sci:v9` 镜像并禁用网络。

试跑测绘文本编解码器时，在 `inputs` 中提供一个样本，并传入 `decode: { format: 'survey', crs: 'EPSG:3857' }`。`format` 须匹配候选的能力标签，`crs` 可省略。宿主将 `decode.input_path` 和 `inputs.source` 设为同一个沙盒路径，拒绝调用方指定输入路径。`max_decompressed_bytes` 上限为 16 MiB，`max_chunks` 上限为 65,536。省略 `decode` 时保留原始样本名称。

试跑 [QGIS Processing 扩展](../ext-qgis-processing/README.zh.md)时，启用可选的 QGIS 包，设置 `GIS_SANDBOX_MODE=L1_OCI`，仅在 `inputs['source.gpkg']` 中提供样本字节。在 `qgis` 中传入 `layer` 和宿主固定的 `executable`、`executableSha256`、`backendVersion`。脚本通过 `params.DISTANCE` 指定距离，模型传空参数对象。回执在 `readback.result.value` 中保留 OGR 核验结果。

通用 Python 算子和编解码器使用 `extensionWorker` 和固定快照，将 `extensionInvocation(descriptor, params, names)` 传给 `job.run`。Python 模块按 `entrypoint.callable` 指定的名称定义一个无装饰器的同步函数，唯一参数是字典，包含值为 `gis.extension.invoke.v1` 的 `protocol`、`kind`、`params`、将文件名映射到 `/input` 下绝对路径的 `inputs`，以及值为 `/output` 的 `output_dir`。写完文件后返回形如 `{"value":{"total":42},"files":["total.txt"]}` 的对象，仅返回 JSON 时使用空文件列表。运行器保留 `result.json`。清理前调用 `readExtensionResult(job, outputs, descriptor)` 核验 JSON、完整文件清单和独立回读的字节。

宿主保留原始 `TrialReceipt`，在人工确认前重新计算载荷摘要并调用 `verifyTrialReceipt(trial, descriptor, payload_sha256)`。`trial_digest` 绑定元数据、样本、载荷、临时清单、审计、执行和回读。回执序列化后须重新试跑。试跑退出时清理私有暂存目录，并向宿主报告清理失败。试跑不发布快照，不改动 `active.json`，也不访问永久签名密钥。

开发宿主将 `extensionAuthoringSchema` 绑定到经授权的工具执行器，用于 Python 算子、自定义文本编解码器和 QGIS Processing 工件。使用 `projectTrialDiagnostics` 和 `projectAuditDiagnostics` 向模型提供结果。诊断使用固定说明和受限的候选载荷相对位置。原始回执仅由宿主持有。收到 `selfRepair: 'once'` 时，宿主只允许在当前轮次内对相同 ID 和类型的候选扩展修订一次。遇到清理、信任、吊销或安全故障时立即停止。

<a id="local-extension-snapshots"></a>
### 本地扩展快照

用 `initializeExtensionSigningKey(keyDirectory, storeRoot)` 配置一对密钥，并在宿主和运行器中独立固定返回的 `pem`。密钥目录的权限为 `0700`，其中仅存放权限为 `0600` 的 PKCS#8 PEM 文件 `ed25519-private.pem`。密钥目录应位于存储目录、源文件树和沙箱挂载范围之外。公钥采用 SPKI PEM，`fingerprint` 是 SPKI DER 字节的 SHA-256 小写十六进制值。

审批记录保存审批人、审批时间、试跑回执摘要和获批载荷摘要。发布前会重新读取文件，以确认签名覆盖的是审核过的字节。描述符记录算子或编解码器类型、能力标签、Python 模块及可调用对象、模式和契约 JSON 对象、`cpu` 或 `sci` 镜像配置、标识、版本及 UTC 创建时间。`payload/` 内必须存在与 Python 模块对应的 `.py` 文件或包入口 `__init__.py`。

每个 `snapshots/<snapshot_id>/` 包含 `payload/`、`manifest.json` 和 `signature.json`。`gis.extension.snapshot.v1` 清单包含 `descriptor`、由 `{path, size_bytes, sha256}` 组成的有序 `files` 数组和 `payload_sha256`。路径按 UTF-8 字节排序。载荷摘要是文件数组以紧凑 UTF-8 JSON 编码后的 SHA-256，编码时排序对象键、保留 Unicode 字符并省略末尾换行。存储模块将尚未添加 ID 的 `descriptor` 和 `payload_sha256` 组成规范 JSON 对象，计算其摘要作为 `snapshot_id`。

`signature.json` 记录 `algorithm`、`key_fingerprint`、`manifest_sha256` 和小写十六进制 `signature`。使用 `manifest.json` 的原始字节计算清单摘要并验证 Ed25519 签名。将已签名的 `snapshot_id` 与请求指定的 ID 对照，并核验每个载荷文件。运行器可以直接使用这些字节完成验签。`verifyExtensionSnapshot(path, pem)` 也接受宿主控制的独立副本。载荷仅允许链接数为一的普通文件及其父目录。发布和验证都会检查路径分段、环境配置文件、私钥文件名以及可识别的私钥编码。

`active.json` 采用 `gis.extension.active.v1` 格式，在 `extensions` 下将扩展 ID 映射到 `snapshot_id`、`enabled` 和按时间倒序排列的 `previous_snapshot_ids`。`resolveActive` 读取一次选中记录并返回已验证的快照供固定使用。`verifySnapshot` 可直接验证指定快照。

POSIX 存储使用宿主控制的私有父目录和同一文件系统中的暂存目录。防止外部进程在操作期间写入源文件树和快照树。更新选中记录可能返回 `ACTIVE_BUSY`，可在上一写入完成后重试。操作中断后，确认上一写入操作已停止并检查 `active.json`，再移除遗留的 `.active.lock`。遇到 `PUBLICATION_UNKNOWN` 时，重新读取选中记录并核验目标，再恢复依赖该快照的操作。

使用同一份宿主日志的快照存储，可以通过 `trust.revocations` 共享一个 `RevocationStore` 或 `RevocationReader` 实例。使用共享写入实例的快照存储会立即看到该实例已提交的撤销记录。独立写入方追加记录后，调用 `refreshRevocations()` 核验新检查点，并为共享该读取器的存储更新检查点。快照操作使用当前固定的检查点，检查点过期时返回 `REVOCATION_INVALID`。

<a id="model-experience"></a>
## 模型体验

### Host review

#### 模型可见内容

开发工作台提供 `gis_extension_author` 和 `gis_extension_manage`。工具通过 `gis.receipt.v2` 返回受限的诊断信息或选中快照的元数据。原始凭据、审核人身份和私有路径只由宿主持有。

#### 令牌影响

开发会话中的工具声明、候选文本和回执字段会消耗令牌。

#### KV 缓存影响

绑定或移除服务会改变工具声明前缀。审批和快照变更不影响工具声明。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- Windows 私有权限采用 Option-1。访问私有签名密钥和快照存储时，宿主无法确认所有权和访问权限，因此拒绝操作并返回 `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED`。原生 Windows ACL 验证延期至 Windows 真机与 CI 阶段。
- 宿主管理证据范围、授权、密钥、最新检查点和安装。日志上限为 1 MiB，要求私有路径和单写者。模板仅在沙箱内计算源文件指纹。静态检查覆盖已知模式，仍须保留沙箱隔离，并独立审查科学适用性和法律合规性。
