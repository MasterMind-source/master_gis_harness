# GIS job management

This package projects native `ctx.jobs` records for a host UI through `ctx.gis.job_view`. It does not register model tools or own execution, scheduling, storage, or cancellation mechanisms.

The service requires an `Agent` context for each call. The supplied session must be the exact live Agent session; native registry access continues to enforce job ownership. `list(session, filter, pageSize, cursor)` supports `all`, `running`, and `terminal`. Cursors are opaque, limited to 2048 characters, and bound to session, filter, page size, and the current registry snapshot. Any registry event invalidates them.

`cancel(session, jobId, reason)` reports the native `requested` or `already-finished` result. A requested cancellation remains `stopping` until producer settlement. The first stopping event observed by the service supplies `cancel.requestedAt`. A native `killed` outcome supplies `cancel.confirmedAt` from the registry's finish time. The process-local registry omits jobs missing after restart and rejects cancellation for unknown IDs.

Native JobView currently has no budget or result-reference linkage. An optional `jobViewMetadata` resolver may supply explicit values; budgets must identify `enforced` or `advisory`. Without explicit linkage, these fields are omitted. Foreground GIS tool calls without a native JobId are not jobs and cannot be cancelled through this service.
