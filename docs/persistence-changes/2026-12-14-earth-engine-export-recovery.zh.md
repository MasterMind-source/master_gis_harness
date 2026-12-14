---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-earth-engine-export-recovery

[English](2026-12-14-earth-engine-export-recovery.md) | 中文

## 概述

在 Session 格式 4 中新增必读的日志事件，记录 Earth Engine 导出意图、操作身份、取消请求及终态观测。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-earth-engine-export-recovery
baseline: false
changes:
  - root: "event:gis-ext-earth-engine/operation"
    previous: null
    after: "e2ce79d4ce4852e33c4a062e5d13e67566ac9b6cd7c1ff165183c2d9194648f4"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现行读取方接受已有 Session 日志，新事件只进入持久化日志。采用上一版事件目录的宿主会拒绝包含此事件的日志。跳过该事件可能导致中断后重复提交。恢复接口在调用传输层之前核对宿主事件目录。

<a id="verification"></a>
## 验证

最终包通过隔离的原生 JSONL 测试，覆盖提交过程中进程终止、重启及取消对账。上一版事件目录拒绝读取该日志并阻止传输。无密钥 Session 语料的三个测试均通过。

<a id="dev-note"></a>
## 开发备注

无。
