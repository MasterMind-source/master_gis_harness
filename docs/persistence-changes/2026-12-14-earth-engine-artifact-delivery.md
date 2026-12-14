---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-earth-engine-artifact-delivery

English | [中文](2026-12-14-earth-engine-artifact-delivery.zh.md)

## Summary

Checkpoints Earth Engine private object selection and published receipt digests in the Session export journal.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The current collector reads earlier export journals with no artifact checkpoints and verifies the original intent before collection. The previous export reader returns RECOVERY_REQUIRED when it encounters either new journal discriminator. Replay refuses invalid order or duplicate checkpoints. Both checkpoints keep provider and object identities outside the Session log.

<a id="verification"></a>
## Verification

The packaged implementation passed real DSH JSONL collection tests with restart, rejection of a changed object generation, replay of the prior export reader, and receipt digest read-back.

<a id="dev-note"></a>
## Dev Note

None.
