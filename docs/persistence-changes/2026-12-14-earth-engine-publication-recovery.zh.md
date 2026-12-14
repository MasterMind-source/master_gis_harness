---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-earth-engine-publication-recovery

[English](2026-12-14-earth-engine-publication-recovery.md) | 中文

## 概述

在原子发布 Earth Engine 输出目录之前记录收据摘要。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-earth-engine-publication-recovery
baseline: false
changes:
  - root: "event:gis-ext-earth-engine/operation"
    previous: "2026-12-14-earth-engine-artifact-delivery"
    after: "1322881764f625284ca1a089b8b7fcd8e99017a4384a9e999ee0c5e303e75aef"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现行读取器接受含有 artifact-selected 和 artifact-published 且没有准备记录的旧日志。上一版回收器拒绝含有新增必读种类的日志。重启时，准备摘要将已有产物与原生 Session 关联，并允许在读回后补齐本地发布检查点。

<a id="verification"></a>
## 验证

发布包用原生 JSONL 持久化验证了真实原子重命名后发布响应丢失、原生 DSH Session 与 JSONL 存储重启、拒绝受损 TIFF 和本地收据恢复，并读取了上一版包写入的发布日志。

<a id="dev-note"></a>
## 开发备注

无。
