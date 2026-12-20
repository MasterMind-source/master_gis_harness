---
description: "Session-authorized native GIS job status and cancellation projection."
kind: package-bundle
---

# GIS job management

English | [中文](README.zh.md)

## Summary

Session-authorized native GIS job status and cancellation projection.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This package projects native `ctx.jobs` records for a host UI through `ctx.gis.job_view`. It does not register model tools or own execution, scheduling, storage, or cancellation mechanisms.

The service requires an `Agent` context for each call. The supplied session must be the exact live Agent session; native registry access continues to enforce job ownership. `list(session, filter, pageSize, cursor)` supports `all`, `running`, and `terminal`. Cursors are opaque, limited to 2048 characters, and bound to session, filter, page size, and the current registry snapshot. Any registry event invalidates them.

`cancel(session, jobId, reason)` reports the native `requested` or `already-finished` result. A requested cancellation remains `stopping` until producer settlement. The first stopping event observed by the service supplies `cancel.requestedAt`. A native `killed` outcome supplies `cancel.confirmedAt` from the registry's finish time. The process-local registry omits jobs missing after restart and rejects cancellation for unknown IDs.

The Host calls `trainingGuard(session, jobId)` for a running trainer and supplies the result as `source.job` to `ctx.schedule.batches.watchTraining`. The guard pins the verified owner and exposes only a status probe and native cancellation. The producer must terminate its process tree and confirm resource release. On `unknown`, reconcile the native job and device before any further work. Never restart automatically.

Native JobView currently has no budget or result-reference linkage. An optional `jobViewMetadata` resolver may supply explicit values; budgets must identify `enforced` or `advisory`. Without explicit linkage, these fields are omitted. Foreground GIS tool calls without a native JobId are not jobs and cannot be cancelled through this service.

Producer limits must be positive finite numbers and carry a recognized budget source. An invalid budget yields `budgetStatus: invalid` while the view continues to report the actual job status and cancellation outcome.

## Dev Note

Job views keep native `status` alongside `commonStatus` and a failure or cancellation `errorCode`. When `jobViewMetadata` supplies a linked `workflowStopReason`, the separate `workflow` result uses the same status and error codes. Each owner retains its own settlement.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-gis-job-management` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
