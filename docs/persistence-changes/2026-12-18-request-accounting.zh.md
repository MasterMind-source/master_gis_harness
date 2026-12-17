---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-request-accounting

[English](2026-12-18-request-accounting.md) | 中文

## 概述

按本地请求关联助手结算，记录失败诊断、显式截断恢复及工具发布结果未知的状态。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-request-accounting
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-17-gis-context-source"
    after: "10c4b47c160725de95ec7b988c8c60fb45c2edb7651644822fe33b343141f5ba"
    decision: same-version
  - root: "event:agent/request-error"
    previous: null
    after: "cae8ef9c6d100ee4840a28224bd3b15d08dfa86de7de9c92498a720efecf85ec"
    decision: same-version
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "70068a20fdff3bbb9deefc242951d9ce49fc61441cdb1f6e23f2fd67cb0193f4"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "79ee9dc1fc9277f4b869600631d963f841754676e925b7bd81a6cd1b2c124fcc"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-17-gis-context-source"
    after: "a1a8b2174a737243d97102f2d4cdb056d8b71a421450d602a2e5e3d72624fc8b"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-17-gis-context-source"
    after: "c90678e25095682252aa27e6afe2b2d0c4f4085a9a316595672133d0047030b3"
    decision: same-version
  - root: "event:tool/result"
    previous: "2026-09-16-session-format-v4"
    after: "9cd49475afbd6fd3a8d0f647cd6e42fbf4f48e3b402cbd9ecee79cf3fbd600c3"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-09-16-session-format-v4"
    after: "4b5b950f34c275eaac083269c887a3697849ed1aaeaaeebbd40bca2d3c272fe2"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-17-gis-context-source"
    after: "b4d85ff119f0cbed2bb7318a703769850cf49c367ddd616c715d938069bbc629"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧版读取器可忽略新增的诊断事件，失败流仍保存在 assistant/attempt。既有事件的新增字段均可选。读取旧日志时按步骤和重试标记统计用量，不推断恢复或发布成功。模型历史仍排除失败尝试和截断的调用。

<a id="verification"></a>
## 验证

离线 Messages 回放覆盖混合重试和显式恢复。会话校验拒绝空请求 ID 和不一致的恢复标记。用量测试对比了检查点恢复和完整回放。Linux 取消测试覆盖 GDAL、QGIS、GRASS 和 Python。

<a id="dev-note"></a>
## 开发备注

无。
