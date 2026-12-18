---
description: "Validate a GIS plan and identify the downstream steps affected by a revision."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-planning

English | [中文](README.zh.md)

## Summary

Validate a GIS plan and identify the downstream steps affected by a revision.

## Table of Contents

- [Usage](#usage)
- [Prepare a plan](#prepare-a-plan)
- [Compare revisions](#compare-revisions)
- [Observe and correct execution](#observe-and-correct-execution)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

A trusted Host consumer can validate a versioned GIS plan and compute which steps need reconsideration after a change. The optional bundle starts disabled. It uses the native Agent and Tool services.

## Prepare a plan

Call `ctx.gisAgentPlanning.prepare(agent, toolSet, draft, signal)` with the actual live Agent and native step admission. A version 1 draft contains a plan ID, goal, up to 64 versioned artifact references and up to 32 steps. Each step identifies a native tool and its declaration hash, optional declared dependencies, typed bindings, explicit scalar literals, typed outputs and a receipt Schema with QC requirements. Use `planningToolSchemaSha256` with a native declaration to calculate the tool hash. Every numeric literal specifies a unit, including `unitless` when appropriate.

A binding names a declared string parameter and refers to either a versioned artifact or a typed output of another step. Output references imply dependencies. The service checks missing references, duplicate IDs, type mismatches and cycles. It checks admitted native tool declarations for required parameters and literal compatibility. Omitted step admission, unavailable tools, declaration drift and argument mismatches yield blockers, which propagate to their dependent steps. `READY_FOR_AGENT` records structural review for that call. Tool execution and authorization remain with the native Host.

## Compare revisions

Call `compare(agent, previous, next, expectedPreviousRevision, signal)` with both complete drafts and the earlier revision digest. The service rejects a stale digest or different plan ID. It returns added and removed steps, changed roots, transitively invalidated existing steps and structurally preserved steps. An input digest change reaches only its consumers and descendants. A goal change affects every surviving step. Re-run `prepare` against current native step admission before using a revised plan.

The integration layer retains the digest returned by `evidenceRevision` separately from its artifact manifest. Pass both revisions, branch, session and verified step receipts to `compareEvidence`. Bind tool and runtime versions, schema, parameter and QC fingerprints and output hashes to each step. Missing or untrusted evidence invalidates producers and descendants. Verified replacements invalidate prior consumers. Always repeat admission and permission checks before reuse.

## Observe and correct execution

Call `observe` with the dispatched tool identity, settled native result, step ID and plan revision. The Host associates calls with steps and keeps the resulting execution-local observations. A completed observation carries the canonical receipt. A failed or cancelled observation carries the native error identity and a retry policy resolved from its code. Unknown codes stop automatic retry.

Call `replan` with a recorded `correct-input` failure and a corrected draft. The correction must change the failed step or its input revision without changing other roots or adding or removing steps. The comparison returns the exact downstream invalidation set. The Host must recheck admission with `prepare` and independently review preserved evidence before dispatching corrected work.

## Dev Note

None.

## Model Experience

### Host planning

#### What the model sees

`@deepseek-ai/dsh-gis-agent-planning` — The package exposes a Host service. A trusted consumer may choose how to present the plan.

#### Token effect

The validation and revision comparison run locally.

#### KV Cache effect

The service makes no prompt or tool declaration changes.

## Known Limitations and Deferred Work

- Typed artifact bindings are symbolic and caller-owned. Checking declarations does not validate file contents, runtime state, authorization or scientific suitability. Receipt Schemas and QC requirements are declared expectations. Structural preservation makes a step a reuse candidate whose evidence still needs review. Persisted plans, unit conversion and scheduling are outside this release.
