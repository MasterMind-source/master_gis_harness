---
kind: upgrade-guide
description: "DeepSeek tool failures have specific error codes and truncated turns close before continuation hooks."
---

# Recovering tool response failures

English | [中文](guide.zh.md)

## Change

Plugins that handle `MALFORMED_RESPONSE` now receive `MALFORMED_TOOL_ARGS_JSON` for broken argument syntax and `UNKNOWN_OR_INACTIVE_TOOL` for unavailable names. The loop owns up to two retries across these codes per step. A `max-tokens` finish closes its turn before `agent/turn-stopping`.

## Migration

1. Update `agent/request-error` listeners to recognize both codes. Delegate retry decisions for them to the loop. Keep handling unrelated `MALFORMED_RESPONSE` failures separately.
2. After a truncated turn, submit a fresh instruction through `agent.followup()` with user source `{ kind: 'user', recoverTurn: n }`, where `n` identifies the preceding truncated turn.
3. Check the new `turn/end` for `recoveredTurn: n` after a clean completion. Count each request once by its local `requestId`.
