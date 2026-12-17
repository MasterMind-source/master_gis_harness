---
kind: upgrade-guide
description: "DeepSeek 工具响应失败使用专用错误码，截断轮次在续跑钩子之前结束。"
---

# 恢复失败的工具响应

[English](guide.md) | 中文

## 变更

原先处理 `MALFORMED_RESPONSE` 的插件在参数语法错误时会收到 `MALFORMED_TOOL_ARGS_JSON`，在工具名不可用时会收到 `UNKNOWN_OR_INACTIVE_TOOL`。循环每步为两种错误合计提供最多两次重试。遇到 `max-tokens` 时，当前轮次在 `agent/turn-stopping` 之前结束。

## 迁移

1. 更新 `agent/request-error` 监听器以识别两种错误码，将这两类重试交给循环，单独处理其他 `MALFORMED_RESPONSE` 失败。
2. 截断后用 `agent.followup()` 提交新指令，用户来源为 `{ kind: 'user', recoverTurn: n }`，其中 `n` 标识刚刚截断的轮次。
3. 新轮次无错误完成后，检查其 `turn/end` 是否包含 `recoveredTurn: n`。每个本地 `requestId` 仅计量一次。
