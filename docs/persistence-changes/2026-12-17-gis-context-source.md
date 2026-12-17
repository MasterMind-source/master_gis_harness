---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-gis-context-source

English | [中文](2026-12-17-gis-context-source.zh.md)

## Summary

GIS workspace summaries use the gis-agent-context message source with a key, digest and optional superseded flag. The shared message source type also appears in inbox, developer message and title request records.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing V4 readers preserve unfamiliar source kinds and their JSON metadata. The message role, text and surface operations retain their existing meaning without the GIS plugin. The new reader accepts all earlier source kinds. Only the GIS bridge uses this kind to track the latest summary and ignores superseded entries.

<a id="verification"></a>
## Verification

All 32 tests in packages/session/session-persistence-jsonl/tests/native-source-admission.spec.ts passed, including reading external source metadata without a producer. All 16 tests in packages/preset/gis-context-bridge/tests/native.test.mjs passed, including context refresh and recovery after compaction in both GIS profiles.

<a id="dev-note"></a>
## Dev Note

None.
