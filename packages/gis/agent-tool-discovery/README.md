---
description: "Discover labelled GIS tools within a live Agent step."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-agent-tool-discovery

A trusted Host consumer can select GIS candidates from one live Agent step. The optional bundle starts disabled. It depends on the native Agent and Tool services.

## Select candidates

Configure `labels` for up to 128 tool names with up to 16 distinct capability tuples per name and declaration digest. Matching keeps each tuple intact. Pagination uses a tool offset. Use `reverify` on a newly resolved step to check the signed binding and current activation. All candidates retain `executable: UNKNOWN`. Each record supplies `name`, `schemaSha256`, `domain`, `capability`, `inputKind` and `outputKind`. Calculate the digest with `toolSchemaSha256` using a native tool declaration. The labels annotate that declaration. The service intersects the labelled tools with the Agent's live scope and the incoming native step admission. Tools outside that intersection contribute no names, schema or counts.

Call `ctx.gisAgentToolDiscovery.discover(agent, toolSet, request, signal)` with the live Agent and its native ToolSet. Filters intersect exact facets, declared input fields and an optional case-insensitive tool-name fragment. Results put exact names first, then prefixes and stable name order, within `limit` of 1–20. An empty match returns `NO_ADMITTED_MATCH` for the labelled scope. Revalidate a result by passing its `snapshotRef` as `expectedSnapshotRef` on another call with the same step and Agent. A new step or change to the approved view rejects with `STALE_SNAPSHOT`. Missing step admission rejects with `STEP_REQUIRED`, and absent Agent identity rejects with `SCOPE_REQUIRED`.

## Model Experience

### Host discovery

#### What the model sees

The service has no model-facing tool. A trusted Host consumer may publish selected facts through a separately owned interface.

#### Token effect

Discovery runs in the Host. Any token cost comes from the caller's chosen presentation.

#### KV-cache effect

The service makes no changes to tool declarations or prompts.

## Known Limitations and Deferred Work

Step admission leaves tool owner, installation state, dispatch permission, backend readiness and professional suitability unresolved. Catalog and runtime provenance joins, installation and activation controls, and persistent snapshots are outside this service. The native executor owns authorization at the time of any later call.
