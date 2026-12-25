---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-request-state-source

English | [中文](2026-12-26-request-state-source.zh.md)

## Summary

The request-state source identifies a replaceable user message containing the authorized context of one model attempt. Inbox, developer message and title request types share the message source union.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-request-state-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-preview-selections"
    after: "29322b6b363a7809b3cfac094e119ae0afd87d26f777089ef13fda33d4dc79c3"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-preview-selections"
    after: "9b5f762fe92078a4fd8281393571a4a9257b3a884fedfb82a8af489cf83d78de"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-preview-selections"
    after: "05ca81d6dbd90a8ffcbd56e6937221893d879ea775cccf7991baa529435f59c3"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-preview-selections"
    after: "b0c3102f0f7c0c6bdf67884d11421d11b852ef696ff2ceaf0ee8b4eeb6317f87"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing messages keep their source and content. New readers need no request state in earlier Sessions. Older readers preserve an unfamiliar source on the existing user/message event and apply the same append and replace operations. The text explicitly requires a fresh authorization check. Neither the source nor its snapshot grants access or authorizes execution.

<a id="verification"></a>
## Verification

The runtime context test replays all six request prefixes across retries and a model switch. It checks removal of withdrawn state and a single tool result. The GIS bridge tests cover selection expiry, file denial and disposal.

<a id="dev-note"></a>
## Dev Note

None.
