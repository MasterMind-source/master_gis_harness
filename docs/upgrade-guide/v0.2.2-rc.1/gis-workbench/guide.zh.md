---
kind: upgrade-guide
description: Web 默认使用 gis-core，并拒绝恢复选择了已移除通用预设的会话。
---

# 将工作迁移到 GIS 配置

[English](guide.md) | 中文

## 变更

Web 默认使用 `gis-core`。GIS 配置遇到 `standard`、`minimal`、`ptc` 和 `cordis` 时会报 `agent-preset/not-found`，会话历史保留原选择。浏览器和计算机自动化、SSH、LSP、通用预设技能、Office 转换及 Python Office 辅助接口已移除。文档、表格和 PDF 仍可只读预览。

GIS 目录查询现在用包清单摘要集合的 SHA-256 标识包版本。旧值为 Git 提交号。

预览来源认证和项目关联现在要求受审生产者的收据。此前部分本地关联仅需匹配路径或工具名。历史 v1 收据仍可读取。

GIS 工作流拒绝空间声明不完整、资产变更未固定快照和监控提案上限超过五次的配置。GIS 工作流 Remote 返回图与证据视图。硬件和共享租约由 `getHardwareStatus` 返回。工作流回执导出会拒绝未完成的运行。新科研包将哈希证据标记从 `receipt` 改为 `recorded-at-execution`。批处理工作流禁止在复合键、输入槽映射和输出模板中引用凭据列。

`vector.reproject` 和 `map.produce` 的发布声明使用新的模式摘要。保存的计划或发现标签如果固定了旧摘要，须先刷新才能使用更新后的声明。

## 迁移

1. 从配置的 `cordis.patch.yml` 移除对已删除插件和预设的引用。清除指向旧预设的 `agent-preset-registry.config.selectedDefault`，并移除 SDK 集成对 `download_office()` 和 `deepseek_harness.office` 的调用。
2. 选择 `gis-core` 或适用的 GIS 配置并新建会话。从旧会话复制必要输入，保留原日志。
3. 确认新会话使用所选 GIS 预设。恢复旧会话时应显示旧预设 ID 并提示迁移。
4. 目录读取方应允许 `source.packageBaseline` 为 64 位十六进制值，核对 `source.toolSource` 为 `static`。运行 `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py` 重新生成目录，追加 `--check` 再次运行以确认一致。
5. 核对生产者 `package.json` 中的 `dshGis` 收据格式和相应授权。证据不足时，用获准的工具向新路径输出，核实调用 ID 和哈希后再执行 `project.associate`。保留原会话不变。
6. 通过 `gisWorkflowDag.getRunSnapshot` 读取运行计数与证据，通过 `getHardwareStatus` 轮询沙箱就绪状态和共享租约。从配置中移除 `gisWorkflowResources` 提供方。使用每个用户的共享账本，或统一指定 `GIS_RESOURCE_BROKER_DB`。另一连接在该数据库中预留的资源应在下一次刷新时显示。
7. 检查 `gis-workflow.v2.json`。为空间数据源填写 `declaredCrs` 和 `declaredUnit`，为激活和回滚固定 `assetSnapshotDigest`，回滚时指定 `params.targetGeneration` 或 `params.targetDigest`。对 `gis.asset.activate`，将 `params.selector` 中的版本号替换为 `gis.asset.list` 列出的已安装包的 `packDigest`（64 位小写十六进制 SHA-256 摘要）。将 `cordis.patch.yml` 中的 `maxMonitorProposals` 设为 0 到 5，验证草稿并审批新摘要。
8. 运行期间使用 `listStepReceipts` 或 `getStepReceipt`。确认 `verifyRunReceiptChain` 返回成功后再调用 `exportRunReceipts`。
9. 读取 `ro-crate-metadata.json` 时兼容新旧标记。检查 `hashEvidence`，避免把标为 `measured-at-export` 的文件摘要当作执行时证据。
10. 在 `params.batch` 中，将 `keyFields`、`sources.*.inputs` 和 `outputs` 改为引用可公开的列。重新验证草稿，再审批新修订。
11. 若本地覆盖了 `gis-agent-tool-discovery.config.labels`，从随包发布的 `gis-core` 配置刷新 `vector.reproject` 对应的 `schemaSha256`。在保存的计划中重新选择受影响的调用，按当前声明验证并审批新修订后再执行。
