---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-earth-engine-publication-recovery

English | [中文](2026-12-14-earth-engine-publication-recovery.zh.md)

## Summary

Records an Earth Engine receipt digest before the atomic directory publication.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The current reader accepts existing journals containing artifact-selected and artifact-published records without the preparation record. The previous collector refuses a journal containing the new required discriminator. On restart the prepared digest binds the existing publication to the original Session and lets the collector finish the local publication checkpoint after read-back.

<a id="verification"></a>
## Verification

The packaged implementation exercised native JSONL persistence through a real atomic rename followed by a lost publication response, a restart of the native DSH Session and JSONL store, corrupted TIFF rejection, and local receipt recovery. It also read an existing publication journal created by the previous package.

<a id="dev-note"></a>
## Dev Note

None.
