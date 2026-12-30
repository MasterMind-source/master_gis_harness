---
description: "Validate GIS plans, compare revisions and execute a reviewed workflow node in an idle Session."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-planning

English | [中文](README.zh.md)

## Summary

Validate GIS plans, compare revisions and execute a reviewed workflow node in an idle Session.

## Table of Contents

- [Usage](#usage)
- [Prepare a plan](#prepare-a-plan)
- [Compare revisions](#compare-revisions)
- [Compile a workflow](#compile-a-workflow)
- [Observe and correct execution](#observe-and-correct-execution)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

For GPU training, request a separately authorized Host `approvedTrainer` run. Free GPU scripts remain blocked even with developer authorization.

The following reference includes deployment and verification details.

A trusted Host consumer can validate a versioned GIS plan and compute which steps need reconsideration after a change. The optional bundle starts disabled. It uses the native Agent and Tool services.

`planCapabilityGap` returns `refuse-creation-mode` for an `unavailable` discovery result and retains its status and reason.

## Prepare a plan

Call `ctx.gisAgentPlanning.prepare(agent, toolSet, draft, signal)` with the actual live Agent and native step admission. A version 1 draft contains a plan ID, goal, up to 64 versioned artifact references and up to 32 steps. Each step identifies a native tool and its declaration hash, optional declared dependencies, typed bindings, explicit scalar literals, typed outputs and a receipt Schema with QC requirements. Use `planningToolSchemaSha256` with a native declaration to calculate the tool hash. Every numeric literal specifies a unit, including `unitless` when appropriate.

A binding names a declared string parameter and refers to either a versioned artifact or a typed output of another step. Output references imply dependencies. The service checks missing references, duplicate IDs, type mismatches and cycles. It checks admitted native tool declarations for required parameters and literal compatibility. Omitted step admission, unavailable tools, declaration drift and argument mismatches yield blockers, which propagate to their dependent steps. `READY_FOR_AGENT` records structural review for that call. Tool execution and authorization remain with the native Host.

## Compare revisions

Call `compare(agent, previous, next, expectedPreviousRevision, signal)` with both complete drafts and the earlier revision digest. The service rejects a stale digest or different plan ID. It returns added and removed steps, changed roots, transitively invalidated existing steps and structurally preserved steps. An input digest change reaches only its consumers and descendants. A goal change affects every surviving step. Re-run `prepare` against current native step admission before using a revised plan.

The integration layer retains the digest returned by `evidenceRevision` separately from its artifact manifest. Pass both revisions, branch, session and verified step receipts to `compareEvidence`. Bind tool and runtime versions, schema, parameter and QC fingerprints and output hashes to each step. Missing or untrusted evidence invalidates producers and descendants. Verified replacements invalidate prior consumers. Always repeat admission and permission checks before reuse.

## Compile a workflow

Use `parseWorkflowV2` on decoded JSON to collect schema failures before compilation. The validation report includes `issues` with allowlisted field paths and fixed hints for fields or the document root. `location.field` gives the first locatable field when available.

Pass decoded `gis-workflow.v2.json` to `compileGisWorkflowV2`. The compiler returns a topological order, resolved ports, node fingerprints and four approval digests. Compilation throws a `WorkflowValidationError` with a diagnostic code and available node, port or edge identifiers. A `gis.asset.activate` node must pin both `assetSnapshotDigest` and the installed pack’s lowercase SHA-256 `packDigest` in `params.selector`. A version selector raises `PACK_DIGEST_REQUIRED`. The Host owns live tool admission and verifies spatial declarations against the actual inputs and outputs.

Configure `extensions.storeRoot` and `extensions.publicKeyPath` on the planning plugin to match the native extension tools. The compiler also accepts these settings in its `extensions` option. Omitted fields use `GIS_EXTENSION_STORE_ROOT` and `GIS_EXTENSION_PUBLIC_KEY_PATH`. The compiler resolves an enabled signed operator or codec and validates its parameter schema and any decode selectors. An explicit `snapshot_id` requires `expected_manifest_sha256`. Keep the returned `workflow` for review and execution. It holds the verified `extensionBinding` and the pinned native arguments. Both enter approval digests. The compiler reports `EXTENSION_WRONG_KIND` when the binding kind differs from the requested tool, before checking manifest pins. The execution bridge rechecks the signature and payload before dispatch.

`gis_format_decode.input_path` accepts a workspace file or a reference to one. Set `params.format` explicitly when connecting this port. Built-in formats such as `geoparquet` run through the native offline decoder. The workflow passes the workspace-relative path from a file reference to the decoder. Calls selecting a signed codec retain their snapshot pins. `gis_extension_run_operator.inputs` accepts a JSON alias map of workspace files, including the slots of a table-driven JSON fan-out. Connect a single workspace file to `input` to bind it as `source`. Both tools retain literal arguments for scalar calls. Their `result` port carries the full native result and `value` carries the decoded or operator payload. `files` provides published file references and `artifact_ref` requires exactly one published file. `receipt_ref` carries the execution receipt digest. Extension calls also include the signed snapshot identity.

For a batch comparison, include nonempty string columns `dataset` and `split` in the approved key alongside the sample identifier. The workflow resolves each `metricFacts` entry with `scope` set to `batch` against that key and reads its `sourceField` from the signed extension result. Use `valid_pixels` for CF quality masks or `n` for matched observations as the numeric reduction’s `valueField`. Missing labels or mixed parent metrics prevent a comparable summary.

A structural node specifies `params.dataType`. An input exposes `output`, an output accepts `input`, and a fan-out binds a homogeneous collection on `input` and exposes its element type on `output`. Every spatial input declares a supported EPSG identifier and coordinate unit, including unconnected sources. Reviewed tool contracts define input parameters, outputs and required bindings. The `vector.reproject` workflow contract accepts EPSG:4326 input and derives its projected output CRS from `targetCrs`. Use the [example workflow](tests/fixtures/gis-workflow.v2.json) for the exact fields and port wiring.

For table preflight, set `params.batch` on a collection input. A [manifest](tests/workflow-batch.test.mjs) declares `keyFields`, a `sources` object keyed by source name and an optional `outputs` map. Each source supplies inline `csv` text or object `rows`, required `columns` typed as `string`, `integer`, `year`, `number`, `path` or `resource`, and an `inputs` map from slot to path or resource column. All sources must have the same key types and exactly one row per key. Output templates such as `{product}/{year}/{region}_ndvi.tif` can qualify ambiguous fields as `{source.field}`. The compiler rejects missing values, unknown fields, unsafe paths and repeated targets across the workflow. Credential column names cannot appear in `keyFields`, `inputs` mappings or `outputs` templates. Unreferenced credential columns can stay in the source table.

File ports and every entry in an operator file map require `path` columns. Bind registered resource identifiers with `resource`. A source mapping to an undeclared column or a column of another type reports `MISSING_REQUIRED_INPUT` with column declaration guidance. A `path` or `resource` binding that differs from the destination port type reports `TYPE_MISMATCH`. Batch approval rejects standalone `.shp` paths because their digests omit companion files.

The input plan exposes `batch.slots` and `batch.samples`. Each sample contains a canonical JSON `itemKey`, typed `fields` by source, bound `inputs`, rendered `outputs` and an `inputDigest` over the key, fields, slots and inputs. Preflight reads no workspace files and does not dispatch samples. Samples sort by Unicode code point in the canonical JSON key.

Before approval, `resolveWorkflowContent(paths, options)` streams each distinct file under the authorized `workspaceRoot`. Optional `discovery` entries check freshness. A Zarr directory contributes one SHA-256 over compact UTF-8 JSON tuples `[relativePath, sizeBytes, sha256]` sorted by JavaScript string order with forward slashes. The Host binds the resulting roots in `params.batch.content` and each sample digest covers its own path entries. The default cumulative read limit is 512 MiB. Larger budgets require both `maxBytes` and `allowLargeFiles: true`. Cancellation, timeout, unsafe paths and changing inputs abort the measurement.

The [cartography declarations](src/workflow-cartography.json) define map, Studio, layout bridge and QGIS Processing ports. Processing selects typed inputs and outputs by `algorithmId`. The reproject recipe takes its output CRS from `parameters.TARGET_CRS`. A statistical chart can bind a zonal statistics report or a workspace artifact reference to `sourcePath`. Set the selector and field mapping in `params.source`. The bridge passes the bound path and any recorded SHA-256 digest to the renderer. An output node can select the rendered files for Host delivery.

Use `computeDirtyNodes` with both revisions of the same workflow. Retain the earlier compiled plan when comparing contract versions. Canvas moves preserve approval digests and node fingerprints. An asset snapshot change invalidates every node that pins it. If the earlier revision fails compilation, comparison requires verified completion fingerprints from the Host. The new revision must compile. When the Host supplies completion fingerprints, a missing or unequal fingerprint also invalidates the node and its descendants.

Call `ctx.gisAgentPlanning.executeWorkflowNode(agent, { compiled, nodeId, runId, bindings }, signal)` for one enabled tool node. Supply exactly the destination port values for incoming edges in `bindings`. Omit it for nodes without incoming edges. Execution rechecks the built-in declaration and fingerprint. Tools compiled only with supplemental declarations cannot run. The optional `onInputSnapshot` callback receives the relative path, SHA-256 and byte count of each input frozen from the Session workspace.

An active turn or maintenance task rejects the call with `SESSION_BUSY`. The bridge uses the Session tool set under `runMaintenance` and requires plugin admission and workbench authorization. Native calls receive the snapshot digest, resource class and budget through `exec.toolSet.gisWorkflow`. Cancellation drains started work before releasing the Session. Check for side effects after a failed call.

`extractVerifiedFacts(result, context)` checks both result projections against `toolName`, `sessionId` and `callId`. Identical facts retain both sources. Contradictions raise `CONFLICTING_VERIFIED_FACTS`. Missing or invalid evidence returns `verified: false` with a diagnostic. Artifact digests are producer claims and require file verification before reuse. The Cordis Host log `gis.workflow.node` records node identity, duration, status, receipt digests and facts. It omits raw arguments and results. It masks private paths and credentials in fact labels. Host exporters determine retention.

Rendered `vector.reproject` receipts may omit PROJ database metadata rows. When both results supply the rows, they must agree. The workflow matches the reported output to the approved destination and passes its Session-relative path to downstream nodes.

GIS Web profiles mount `@deepseek-ai/dsh-gis-agent-planning/workflow-dag` alongside the [workflow Host](../../schedule/schedule/README.md). The nine `gis.workflow.*` tools return `gis.receipt.v2` status and validation facts. The create, validate and revision tools describe the required `gis-workflow.v2` fields and how to connect graph ports. Approval asks the Session operator to confirm the four reviewed digests. Execution starts when the Session is idle.

The default workflow lookup uses audited package declarations. A tool without a declaration fails compilation unless a trusted caller explicitly supplies supplemental semantics. Projected rasters can declare unitless data values such as NDVI. An enabled node whose declared thread requirement exceeds the workflow budget fails with `BUDGET_EXCEEDED`. The Host can verify nested native fact cards and consult a separate, bounded readback file in the Session workspace when the summary lacks required evidence.

## Observe and correct execution

Call `observe` with the dispatched tool identity, settled native result, step ID and plan revision. The Host associates calls with steps and keeps the resulting execution-local observations. A completed observation carries the canonical receipt. A failed or cancelled observation carries the native error identity and a retry policy resolved from its code. Unknown codes stop automatic retry.

Call `replan` with a recorded `correct-input` failure and a corrected draft. The correction must change the failed step or its input revision without changing other roots or adding or removing steps. The comparison returns the exact downstream invalidation set. The Host must recheck admission with `prepare` and independently review preserved evidence before dispatching corrected work.

## Dev Note

The `/workflow-types` entry supplies workflow intent, approval digests and node reuse decisions to Client and Remote consumers. Its imports stay independent of the Host compiler and sandbox.

## Model Experience

### Host planning

#### What the model sees

`@deepseek-ai/dsh-gis-agent-planning` — The package exposes a Host service. A trusted consumer may choose how to present the plan.

#### Token effect

The validation and revision comparison run locally.

#### KV Cache effect

Mounting the optional workflow plugin adds its tool declarations to model requests. The planning service alone adds no prompt text.

## Known Limitations and Deferred Work

- Typed artifact bindings are symbolic and caller-owned. Checking declarations does not validate file contents, runtime state, authorization or scientific suitability. Receipt Schemas and QC requirements are declared expectations. Structural preservation makes a step a reuse candidate whose evidence still needs review. Persisted plans, unit conversion and scheduling are outside this release.
