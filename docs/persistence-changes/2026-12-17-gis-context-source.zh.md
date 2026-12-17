---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-gis-context-source

[English](2026-12-17-gis-context-source.md) | 中文

## 概述

GIS 工作区摘要使用 gis-agent-context 消息来源，记录 key、digest 和可选的 superseded 标记。收件箱、开发者消息和标题请求记录也引用该消息来源类型。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-gis-context-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "ec76094898c2bd5fe51e4779822399a4924071ff1f231ed23463a01b3739e2a4"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "7fb08a989da6bf42d8925f1b00231217d3313489dccca057ebffc61cae07497b"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "b6ea96a55d5a387a356be83ac5923c089f959c2f8d724ad5ad3710517e0c9e7b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "0f02b500f09c01c89cfdb0641793b68093bdbc53533728eeaa74ba9092b7d821"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现有 V4 读取器保留未知来源类型及其 JSON 元数据。未安装 GIS 插件时，消息角色、文本和会话表面操作仍保持原义。新读取器接受全部既有来源类型。仅 GIS 上下文桥按这一类型跟踪最新摘要，并忽略已替换的条目。

<a id="verification"></a>
## 验证

packages/session/session-persistence-jsonl/tests/native-source-admission.spec.ts 的 32 项测试全部通过，覆盖未安装生产者时读取外部来源元数据的行为。packages/preset/gis-context-bridge/tests/native.test.mjs 的 16 项测试全部通过，覆盖两套 GIS 配置中的上下文刷新和压缩后恢复。

<a id="dev-note"></a>
## 开发备注

无。
