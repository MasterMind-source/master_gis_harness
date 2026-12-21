---
kind: upgrade-guide
description: Web 默认使用 gis-core，并拒绝恢复选择了已移除预设的会话。
---

# 将工作迁移到 GIS 配置

[English](guide.md) | 中文

## 变更

Web 默认使用 `gis-core`。GIS 配置遇到 `standard`、`minimal`、`ptc` 和 `cordis` 时会报 `agent-preset/not-found`，会话历史保留原选择。浏览器和计算机自动化、SSH、LSP、通用预设技能、Office 转换及 Python Office 辅助接口已移除。文档、表格和 PDF 仍可只读预览。

GIS 目录用包清单摘要集合的 SHA-256 取代 Git 提交号来标识包版本。

预览来源认证和项目关联要求受审生产者的收据。仅匹配路径或工具名已不足以建立关联。历史 v1 收据仍可读取。

GIS 工作流拒绝不完整的空间声明、未固定快照的资产变更、超过五次的监控提案上限和未完成运行的回执导出。工作流 Remote 将图和证据查询与硬件和租约查询分开。批处理禁止在复合键、输入映射和输出模板中引用凭据列。RO-Crate 将哈希证据标记从 `receipt` 改为 `recorded-at-execution`。

`vector.reproject` 和 `map.produce` 的模式摘要已变更。固定旧摘要的计划和发现标签须更新。

## 迁移

1. 从 `cordis.patch.yml` 移除已删除的插件、预设行及失效的 `agent-preset-registry.config.selectedDefault` 值。移除 SDK 集成对 `download_office()` 和 `deepseek_harness.office` 的调用。
2. 选择 `gis-core` 或其他 GIS 配置并新建会话。复制必要输入，保留原日志。
3. 核对新会话的预设。恢复已移除的预设时应显示其 ID 并提示迁移。
4. 允许 `source.packageBaseline` 为 64 位十六进制值。核对 `source.toolSource` 为 `static`。运行 `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py` 重新生成目录，追加 `--check` 再次运行。
5. 核对生产者 `package.json` 中的 `dshGis` 收据格式和授权。证据不足时，用获准的工具向新路径输出。核实调用 ID 和哈希后再执行 `project.associate`。
6. 通过 `gisWorkflowDag.getRunSnapshot` 读取运行计数与证据，通过 `getHardwareStatus` 轮询沙箱就绪状态和共享租约。移除 `gisWorkflowResources` 提供方。使用每个用户的共享账本，或统一指定 `GIS_RESOURCE_BROKER_DB`。刷新后核对另一连接的资源预留。
7. 在 `gis-workflow.v2.json` 中为空间数据源填写 `declaredCrs` 和 `declaredUnit`。为激活和回滚固定 `assetSnapshotDigest`。回滚须指定 `params.targetGeneration` 或 `params.targetDigest`。对 `gis.asset.activate`，将 `params.selector` 中的版本号替换为 `gis.asset.list` 列出的已安装包的 `packDigest`（64 位小写十六进制 SHA-256 摘要）。将 `cordis.patch.yml` 中的 `maxMonitorProposals` 设为 0 到 5，验证并审批新摘要。
8. 运行期间使用 `listStepReceipts` 或 `getStepReceipt`。确认 `verifyRunReceiptChain` 成功后再调用 `exportRunReceipts`。
9. 读取 `ro-crate-metadata.json` 时兼容新旧标记。排除 `hashEvidence` 为 `measured-at-export` 的哈希，避免将其用作执行时证据。
10. 在 `params.batch` 中让 `keyFields`、`sources.*.inputs` 和 `outputs` 引用公开列。重新验证后再审批新修订。
11. 若本地覆盖了 `gis-agent-tool-discovery.config.labels`，从随包发布的 `gis-core` 配置刷新 `vector.reproject` 对应的 `schemaSha256`。在保存的计划中重新选择受影响的调用，按当前声明验证并审批后再执行。
