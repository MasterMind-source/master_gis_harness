---
description: "当前 DSH profile 的 GIS 组合包选择、会话工具准入和已批准算子执行。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-plugin-activation

[English](README.md) | 中文

## 概述

在当前 DSH profile 中预演 GIS 组合包选择、管理会话工具准入并运行已批准的算子。

## 目录

- [用法](#usage)
- [Profile 预演](#profile-preview)
- [会话工具准入](#session-tool-admission)
- [配置变更与恢复](#profile-mutation-and-recovery)
- [已批准算子](#approved-operators)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在受信任的 DSH 宿主 profile 启用默认关闭的 `gis-plugin-activation` 条目后，可调用 `ctx.gisPluginActivation`。服务读取原生 PluginManager 的组合包库存、Loader 状态及当前 profile。

<a id="profile-preview"></a>
## Profile 预演

宿主运营方提供版本为 1 的映射和映射修订号，最多包含 128 个逻辑 GIS ID。每项包含 `id`、`binding`、`requires`、`optional` 和 `readiness`。绑定使用为该 profile 核准的精确 `{ bundle, rowId, moduleName }`，待实现的条目使用 `null`。就绪状态取 `not-required`、`ready`、`unavailable` 或 `unknown`，随映射数据一起提供。

对当前 profile 调用 `readActivationStatus({ kind: 'profile', id: profileName }, signal)`。返回值含映射摘要和当前实例绑定的快照 ID，并分别记录保存选择、启动装配和观察到的 Loader 阶段。缺失的 Loader 观测记为 `null`。

将返回的 ID 传给 `previewActivation({ scope, expectedSnapshot, enable, disable }, signal)`。两个列表使用互不重复的逻辑 ID，且至少一个列表非空。服务重新读取 profile 并拒绝过期 ID。启用闭包按必需依赖在前的顺序展示。缺失的可选依赖产生警告。存在阻断项时清空建议变更。停用预演保留其他已保留映射条目的依赖。建议变更限于原生无保护限制、无覆盖、恰有一个匹配声明条目且未观察到与其他层冲突的组合包。

结果给出供审阅的 profile 级组合包选择及该 profile 的活动 Session 数量。列表不会改变原生组合包的装配顺序。宿主未提供 HMR 时，结果标记需重启。宿主存在 HMR 时，预演中的生效方式保持未知。

Bundle 名称或 Loader 条目标识重复会导致清单存在歧义。状态查询和预览会返回 `HOST_UNAVAILABLE`，并停止生成或应用选择。请刷新宿主清单后重试。

<a id="session-tool-admission"></a>
## 会话工具准入

选择非空时，宿主可向 `stage` 传入同步检查函数 `canCommit`。挂载器在所有注册就绪后执行检查。检查拒绝时，挂载器释放新增注册并保留原选择。

Agent 的工具及其依赖仍获准使用时，可信宿主可通过 `serviceFor` 查询该 Agent 的 `gisViewerDelivery` 或 `gisGeoaiReview` 私有服务。GeoAI CPU 请求仍须取得与具体脚本、输入摘要和沙箱设置绑定的一次性审批。撤销授权立即关闭服务查询，即使先前的调用仍在执行。

按需加载时，`gis-map-production` 优先使用宿主已有的 `gisMapSemanticQa` 服务。宿主未提供时，插件注册私有服务，卸载时一并释放。两种服务均不通过 `serviceFor` 暴露。

对每个需要确认后才能访问现有无条件全局工具的 Agent 调用 `gateSessionTool(agent, name)`。句柄初始拒绝访问。`confirm(signal)` 允许后续步骤访问，`revoke()` 使尚未执行的调用失效，`restore()` 恢复继承访问。再次确认会使上一次注册失效。原生作用域将准入绑定到当前 Agent。

`workflowAdmission(agent, pluginId, name, toolSet, signal)` 检查已映射的规范插件及当前会话已有的准入。存在组合包绑定时，还要求组合包已选中并启动，且加载器条目处于活动状态。返回的函数在派发前复核会话、路由修订和注册身份。返回 `undefined` 或复核失败时停止执行。该检查不会确认已撤销的授权。 激活服务只认可自身确认的工具包装。独立调用方的私有映射不能授予工作流访问权限。

订阅 Node.js 诊断频道 `dsh.gis.coldstart` 可接收 `activation` 和 `first_call` 计时，分别对应确认授权和该次确认后的首次工具执行。

<a id="profile-mutation-and-recovery"></a>
## 配置变更与恢复

将刚确认的单项意图传给 `applyProfileSelection`。收据记录 PluginManager 的执行结果及调用前后的配置摘要。将原始收据传给 `compensateProfileSelection`，通过 PluginManager 请求逆向变更。补偿会拒绝已检测到的配置漂移，并要求原有组合顺序可恢复。遇到漂移、结果未知或逆向变更失败时，调用 `readProfileRecoveryState`，依据已记录的意图核对配置清单与补丁，再重启配置。

<a id="approved-operators"></a>
## 已批准算子

在宿主配置中设置 `extensions.storeRoot` 和 `extensions.publicKeyPath`，或设置 `GIS_EXTENSION_STORE_ROOT` 和 `GIS_EXTENSION_PUBLIC_KEY_PATH`。使用绝对路径，并将受信任的 Ed25519 公钥 PEM 放在扩展存储目录之外。完成配置后，服务注册 `gis_extension_run_operator`。可选配置 `extensions.maxInputBytes`、`extensions.maxOutputBytes` 和 `extensions.timeoutMs` 默认分别为 512 MiB、16 MiB 和 120 秒。

通过 `extensions.trustDomain` 或 `GIS_EXTENSION_TRUST_DOMAIN` 指定预期签名域，默认值为 `local-authoring`。使用 `release` 或 `dev-test` 时，还需通过 `extensions.revocationPublicKeyPath` 或 `GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH` 指定存储目录之外独立固定的撤销签名公钥 PEM。本地存储默认使用配置的签名公钥核验撤销记录。在 `<storeRoot>.revocations.jsonl` 配置 v2 签名日志，保护同目录下的 `.checkpoint` 和 `.floor`。迁移旧日志时保留既有撤销记录，启用旧快照前先按预期域重新签发。

传入 `extension_id` 或唯一的算子 `capability_tag`。调用 `ctx.gisPluginActivation.listApprovedExtensions({ kind: 'operator', capability })` 获取签名描述符和清单摘要。传入返回的 `snapshot_id` 和可选的 `expected_manifest_sha256` 可固定已启用版本。每次执行都会重新核对启用状态、签名域、签名和撤销状态。启用版本变更后，旧 pin 需要重新审批选择。恢复审批会校验签名清单的精确摘要及撤销状态。历史审计返回冻结证据，并记录快照是否已被撤销。

使用 `approvedExtensionsConfigured` 判断扩展存储是否已配置。每次列出扩展都会读取当前启用记录，快照或撤销状态验证失败时拒绝返回结果。可读取和访问的存储目录缺少 `active.json` 时返回空清单。存储目录缺失或不可访问时核验失败。宿主收到的是签名描述符，其中的清单文本仍是不可信数据。并发读取相互独立。插件卸载时取消在途读取并等待其结束。

`params` 是按描述符模式校验的 JSON 对象。`inputs` 将沙箱文件名映射到会话相对文件路径。选中的快照按其签名指定的 CPU 或科学计算镜像离线运行。传入 `output_dir` 可将已验证的产物与 `result.json` 原子发布到新的会话相对目录，其父目录必须已存在。省略发布目录时，返回值和已验证的文件元数据，沙箱清理会删除临时文件。

收据记录准确的快照和清单标识、镜像与沙箱后端，以及已验证的产物大小和摘要。验证或模式检查拒绝时，停止后续执行或发布。如果沙箱报告发布结果未知，重试前先检查目标目录。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 宿主预演

#### 模型能看到什么

无。受信任的宿主调用方直接访问服务。

#### Token 影响

无。

#### KV Cache 影响

无。

### 已批准算子工具

#### 模型能看到什么

完成配置的 profile 公布 `gis_extension_run_operator`。调用以文本返回规范的 JSON 收据。

#### Token 影响

工具模式占用提示词 token。每次调用将算子返回值和收据元数据加入对话。

#### KV Cache 影响

切换活动快照后，已注册的工具模式保持固定。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 配置写入由原生管理器负责。原生管理器没有比较并交换接口，外部配置编辑需与 GIS 激活请求串行执行。多项计划仅供审阅。运维人员负责映射完整性与就绪证据。

路径 A 确认已映射工具时记录宿主的当前路由修订。路由改变后，准入及已准备的调用失效。
