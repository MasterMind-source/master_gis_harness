---
description: "Read-only GIS context selection over a live Session's authorized file references."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-context

English | [中文](README.zh.md)

## Summary

Read-only GIS context selection over a live Session's authorized file references.

## Table of Contents

- [Usage](#usage)
- [Select context](#select-context)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the optional `gis-agent-context` bundle entry when a trusted Host consumer needs to select GIS metadata for one live Session. The service uses the native Session and filesystem providers. Its defaults allow 32 references, 32,768 UTF-8 output bytes and 5 seconds per call. Set `maxReferences`, `maxBytes` and `timeoutMs` in the bundle entry to change those ceilings.

`gisAgentContext.limits` gives consumers the deployed reference and snapshot byte ceilings. `GIS_CONTEXT_LIMITS` gives the package maxima of 128 references and 1 MiB.

## Select context

Call `ctx.gisAgentContext.select(session, request, authorize, signal)` with the attached Session, its explicitly associated relative file references, the task facets and fields, and the item and JSON byte budgets. The trusted owner supplies the file revision and attributable observations, and checks the Session, each candidate and its observations in `authorize`. The service checks that grant before looking up the file and again before publishing its observations. The owner must honor the signal and use the live grant on each call.

The native filesystem resolves each file within the Session's workspace and compares its current revision to the supplied revision. Snapshot fields distinguish checked facts, user statements, unknown values, contradictory checks and stale files. Denied references appear only as a count. The service reads file metadata and projects the supplied observations as literal data. It ranks explicit selections first, followed by direct dependencies, project results and related metadata. Facet overlap and stable reference IDs break ties.

Checked observations can include geometry type, CRS, bands and extent.

Required-field gaps count unresolved values across authorized references, including references dropped by the budget. The service keeps each retained reference, its source attribution and its supplied limitations together. If the complete JSON exceeds the byte budget, it removes the lowest-ranked references. A budget too small for the envelope and gaps rejects with `GIS_CONTEXT_INPUT`. Invalid request bounds also reject with that code. An unavailable Session or workspace rejects with `GIS_CONTEXT_SCOPE`. Cancellation, timeout and provider errors reject the whole request. Discard the result if the grant or source changes after selection and call `select` again before using it for another operation.

When `gis-hardware-advisor` is mounted, the snapshot can include `hardwareGuidance` after the selected references fit. Guidance shows detection, verified sandbox execution and isolation for each backend. It gives a reviewed-workload placement preview, CPU thread budgets and a memory estimate.

The service rechecks the file revision after the publication grant. If the file changed during selection, the reference is stale and the snapshot suppresses the previous field values.

## Dev Note

None.

## Model Experience

### Host selection

#### What the model sees

The host service returns a typed snapshot to the caller. With the advisor mounted, the model also receives a compact `hardwareGuidance` payload through native runtime context for its live Session.

#### Token effect

Optional hardware guidance adds a fixed set of backend states and one compact placement recommendation. The Host snapshot budget measures UTF-8 JSON bytes.

#### KV Cache effect

Hardware guidance uses the runtime context snapshot. A change in guidance updates that snapshot.

## Known Limitations and Deferred Work

- The service uses explicitly supplied selections and observations. It holds each snapshot in the caller's memory and checks native file revisions for the current call. Automatic retrieval from project metadata, managed snapshot persistence and replay, and tokenizer budgeting are deferred. Professional metadata extraction and scientific validation remain with the observation owner.
