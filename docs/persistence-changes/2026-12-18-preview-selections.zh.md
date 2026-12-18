---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-preview-selections

[English](2026-12-18-preview-selections.md) | 中文

## 概述

RPC 消息来源可携带入队时已核验的预览选择快照。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-preview-selections
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-request-accounting"
    after: "c9c982c5fd09e3c85f1887840d03f8f213b388a81275ab3ecb64b01ad887d49a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-request-accounting"
    after: "71731fc9154cf987f008f2e3f6132eec86f95ccc7f55dbba7a29af6fbb230937"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-request-accounting"
    after: "9413e4ee2ad60001911742a5b7580f26dae8b1e98f24b1877b77c62a40c41fef"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-request-accounting"
    after: "f7e30f863eb6e3b1c41189c57dd6a2605d7acc09ba5306eeb1fcf0d2f59c3d81"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧读取器可忽略可选字段并继续读取日志中的上下文消息。新读取器将缺失字段视为无选择。凭证不落入日志。

<a id="verification"></a>
## 验证

会话与输入框串行回归通过 202 项，覆盖选择重试、拒绝重放和消息不含凭证。

<a id="dev-note"></a>
## 开发备注

无。
