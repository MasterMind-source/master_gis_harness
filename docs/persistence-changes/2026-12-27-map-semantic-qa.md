---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-27-map-semantic-qa

English | [中文](2026-12-27-map-semantic-qa.zh.md)

## Summary

The map/semantic-qa event records a prepared image request, its PNG identity and budget reservation or the resulting untrusted critique and digest. Both records carry the tool call ID.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-map-semantic-qa
baseline: false
changes:
  - root: "event:map/semantic-qa"
    previous: null
    after: "80d462a91a5887afb91857c9590ccb065c737b7dc2520780419a7c054ae546b3"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Version 4 logs without this event retain their original meaning. The event is log-only and does not project into model history. Older readers reject the unknown required discriminator before resuming the Session. Readers that recognize it retain both records without replaying the request.

<a id="verification"></a>
## Verification

The offline semantic-qa.test.ts Host test exercised a real SessionStore, refusal without a flush listener, input flush before streaming, result flush and empty derived message history.

<a id="dev-note"></a>
## Dev Note

None.
