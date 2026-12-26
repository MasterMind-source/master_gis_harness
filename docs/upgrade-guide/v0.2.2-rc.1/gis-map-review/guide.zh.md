---
kind: upgrade-guide
description: "GIS 启动器现在要求明确授权视觉模型才能发送图片。"
---

# 授权 GIS 图像请求

[English](guide.md) | 中文

## 变更

此前 GIS 代理允许任意已计价模型接收图片。现在只有操作员明确批准的模型才能接收图片，文本请求沿用原策略。早于[地图评审事件](../../../persistence-changes/2026-12-27-map-semantic-qa.zh.md)的读取器无法重新打开包含该事件的会话。

## 迁移

1. 如需发送图片，在启动器的 `policy.json` 中将完整模型 ID 加入 `visionModels`，并在 `rates` 中提供完整费率。如需地图评审，还要配置[宿主限额](../../../../packages/gis/launcher-core/README.zh.md#host-policy)。
2. 重启整个启动器并使用当前版本的会话读取器。调用 `map.produce_cartography` 时启用 `semanticQa.enabled`，在清单中核对 `selectedBundle` 和 `semanticCritiqueSha256` 或 `semanticQaSkippedReason`。
3. 旧视觉质检回执若缺少标注保留率或版面完整性测量值，先重新生成再用于工作流。保留原文件并使用新输出目录。
