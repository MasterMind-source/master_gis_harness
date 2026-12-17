---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-request-accounting

English | [中文](2026-12-18-request-accounting.zh.md)

## Summary

Correlate assistant settlements with local requests and record failure diagnostics, explicit truncation recovery and unknown tool publication outcomes.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Older readers can ignore the new diagnostic event because the failed stream remains on assistant/attempt. All added fields on existing events are optional. Readers of earlier logs use the step and retry markers for usage and infer neither recovery nor publication. Model history still excludes failed attempts and truncated calls.

<a id="verification"></a>
## Verification

Offline Messages replay exercised mixed retries and explicit recovery. Session envelope tests rejected empty request IDs and inconsistent recovery markers. Token-meter tests compared checkpoint recovery with full replay. Linux cancellation tests covered GDAL, QGIS, GRASS and Python.

<a id="dev-note"></a>
## Dev Note

None.
