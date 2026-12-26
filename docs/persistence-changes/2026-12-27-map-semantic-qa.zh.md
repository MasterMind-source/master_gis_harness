---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-27-map-semantic-qa

[English](2026-12-27-map-semantic-qa.md) | 中文

## 概述

map/semantic-qa 事件记录已准备的图像请求、PNG 标识和预留费用，或不可信评审原文及其摘要。两种记录都包含工具调用 ID。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-map-semantic-qa
baseline: false
changes:
  - root: "event:map/semantic-qa"
    previous: null
    after: "80d462a91a5887afb91857c9590ccb065c737b7dc2520780419a7c054ae546b3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

不含此事件的第 4 版日志保持原义。该事件仅供审计，不进入模型历史。旧读取器遇到未知的必需事件类型会在恢复会话前拒绝读取。新读取器保留两种记录，不会重发请求。

<a id="verification"></a>
## 验证

semantic-qa.test.ts 的离线宿主测试使用真实 SessionStore，覆盖缺少刷盘监听器时拒绝调用、流式请求前刷盘、结果刷盘以及派生消息历史为空。

<a id="dev-note"></a>
## 开发备注

无。
