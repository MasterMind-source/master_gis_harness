---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-preview-selections

English | [中文](2026-12-18-preview-selections.zh.md)

## Summary

RPC message sources can carry the serialized preview selections verified at admission.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-preview-selections
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-request-accounting"
    after: "c9c982c5fd09e3c85f1887840d03f8f213b388a81275ab3ecb64b01ad887d49a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-request-accounting"
    after: "71731fc9154cf987f008f2e3f6132eec86f95ccc7f55dbba7a29af6fbb230937"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-request-accounting"
    after: "9413e4ee2ad60001911742a5b7580f26dae8b1e98f24b1877b77c62a40c41fef"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-request-accounting"
    after: "f7e30f863eb6e3b1c41189c57dd6a2605d7acc09ba5306eeb1fcf0d2f59c3d81"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older readers can ignore the optional field and still read logged context messages. New readers treat its absence as no selection. No credential is persisted.

<a id="verification"></a>
## Verification

The serial Session and composer regression run passed 202 tests, including selection retries, replay rejection and receipt removal from logged messages.

<a id="dev-note"></a>
## Dev Note

None.
