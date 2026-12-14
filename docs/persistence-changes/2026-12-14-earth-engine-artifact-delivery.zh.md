---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-earth-engine-artifact-delivery

[English](2026-12-14-earth-engine-artifact-delivery.md) | 中文

## 概述

在 Earth Engine 导出会话日志中持久化私有对象选择与已发布收据的摘要。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-earth-engine-artifact-delivery
baseline: false
changes:
  - root: "event:gis-ext-earth-engine/operation"
    previous: "2026-12-14-earth-engine-export-recovery"
    after: "aacc03f9099aa6dc8e9073579b575a6c4b1e87abd07edee91de51f631a5a26d4"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现行回收器可读取没有产物检查点的既有导出日志，并在回收前核对原始意图。上一版导出读取器遇到两个新增事件种类任意一项时返回 RECOVERY_REQUIRED。回放拒绝错误次序和重复检查点。两个检查点均将服务商和对象身份保留在会话日志之外。

<a id="verification"></a>
## 验证

最终包通过真实 DSH JSONL 回收测试，覆盖重启、拒绝变化的 generation、上一版导出读取器回放和收据摘要读回。

<a id="dev-note"></a>
## 开发备注

无。
