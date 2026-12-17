---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-earth-engine-export-recovery

English | [中文](2026-12-14-earth-engine-export-recovery.zh.md)

## Summary

Records Earth Engine export intent, operation identity, cancellation and terminal observations as required log-only events in Session format 4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Current readers accept existing Session logs and keep the new event outside model history. A reader with the previous event catalog refuses a log containing the new required event. Skipping that event could make an interrupted export eligible for duplicate submission. The recovery API checks the deployed catalog before calling its transport.

<a id="verification"></a>
## Verification

The packed plugin passed the isolated native JSONL tests, including a process kill during submit, restart, and cancellation reconciliation. The previous catalog refused the resulting log and prevented transport. The keyless Session corpus passed all three tests.

<a id="dev-note"></a>
## Dev Note

None.
