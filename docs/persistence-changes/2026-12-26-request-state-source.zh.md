---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-request-state-source

[English](2026-12-26-request-state-source.md) | 中文

## 概述

request-state 来源标记记录单次模型请求获准上下文的可替换用户消息。收件箱、开发者消息和标题请求共用消息来源联合类型。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-request-state-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-preview-selections"
    after: "29322b6b363a7809b3cfac094e119ae0afd87d26f777089ef13fda33d4dc79c3"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-preview-selections"
    after: "9b5f762fe92078a4fd8281393571a4a9257b3a884fedfb82a8af489cf83d78de"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-preview-selections"
    after: "05ca81d6dbd90a8ffcbd56e6937221893d879ea775cccf7991baa529435f59c3"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-preview-selections"
    after: "b0c3102f0f7c0c6bdf67884d11421d11b852ef696ff2ceaf0ee8b4eeb6317f87"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有消息保留原来源和正文。新读取器读取旧会话时无需请求状态。旧读取器保留 user/message 事件中不熟悉的来源，照常执行追加与替换。正文明确要求重新核验授权。来源和快照均不授予访问权或执行权。

<a id="verification"></a>
## 验证

运行时上下文测试回放跨重试和模型切换的六个请求前缀，核对撤权后移除旧状态且只有一条工具结果。GIS 桥接测试覆盖选区失效、文件拒绝与卸载。

<a id="dev-note"></a>
## 开发备注

无。
