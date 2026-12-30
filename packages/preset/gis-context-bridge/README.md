---
description: "GIS workbench context and capability discovery composition."
kind: package-reference
---

# @deepseek-ai/dsh-gis-context-bridge

English | [中文](README.zh.md)

## Summary

GIS workbench context and capability discovery composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The workbench rules group decisive questions before analysis, require requested deliverables and distinguish unobserved capabilities from pack, policy and runtime restrictions. Deferred tools take effect on the next step. Select a preset before the first turn and restart after switching packs in Launcher. For two-date imagery, check declared QA before change detection. Missing QA leaves cloud quality unknown.

During a supervised pack switch, active Agent maintenance, including manual context compaction, returns `busy` and leaves admission open. A frozen Host refuses new maintenance until release.

For authorized Sessions, the pre-step hook adds verified RPC selection snapshots as data in a logged context message. User text and attachment names cannot supply these snapshots.

Before the first model request, the bridge logs a workspace manifest with the active profile, packs, tool tiers, invocable skills and authorized files. The default source checks the workspace root and direct files in `assets/` and `inputs/`. The preview service supplies available first-layer geometry, CRS, raster band count and bounds. Missing fields are unknown. Deployments can supply Session-specific candidates, observations and grants.

Set `maxBytes` (default 4,096, range 128–4,096) for each serialized context section, `maxItems` (default 8, range 1–128) for displayed workspace entries, `maxReferences` (default 24, range 1–128) for inspected references, `snapshotBytes` (default 32,768, range 1–1,048,576) for the service snapshot, and `selectionTurnBytes` (default 32,768, range 1–32,768) for the serialized selection details in one turn. The service ceilings also apply. `gisContextBudgetSchema` resolves these settings and validates `historicalCodePolicy`. An explicit bridge policy overrides the loop policy for live Sessions in this store unless a different preset is selected. Requests, token measurements and summaries use the same thresholds. Omit the setting to inherit the loop or Session defaults.

Each model attempt logs the current GIS state, including an opaque workspace identity, configured profile and pack versions, live thematic tool admission, the selection version and available workflow IDs and approval digests. Budget omissions and thematic tool changes appear in the state. A host with asynchronous workspace grants supplies a synchronous `authorizeRequestState` check for model attempts. Each retry also rechecks the admitted files. A denied or unresolved file grant clears the workspace and selections. A changed or missing selection version removes prior selection details. Live owners can provide `readSelectionState` and `readWorkflowState` to expose refreshed identifiers or withdraw them. By default, selection versions expire at the turn boundary and receipt digests come from verified completed workflow runs.

The revision covers file versions, visible metadata, enabled packs, admitted schemas and skills. Changes replace earlier bridge messages on the model surface. The log retains the original events. Access failures produce a refusal without paths.

When packs declare thematic tools, `gis_set_active_tools` takes the complete desired list of deferred names. The selection is replaced atomically and becomes available from the next step. The bridge rechecks every requested route after loading. If validation, preparation or a route check fails for any tool, the previous selection stays in effect. Passing `[]` revokes all thematic tools immediately and waits for calls already running to finish. The response lists admitted immediate GIS tools under `alreadyActive`. Requesting only these tools preserves the thematic selection. After reopening a Session, select the deferred tools again before using them.

A rejected selection returns `UNAVAILABLE` with `unavailableTools`, `suggestedPacks` and `guidance`. Each reported name carries a reason for an unrecognized name, a tool outside the profile's deferred list, a denied route, or a refusal whose cause could not be assigned to that name. Pack suggestions identify documented owners in the official library catalog. Installation and readiness require separate verification. Use `gis_discover_capabilities` to check exact names and current availability. Retry only after correcting the full list or after availability changes.

The Host can supply `thematicActivation.pluginConfigs` by catalog ID and resolve the approved exports with `thematicActivation.resolvePlugin`. The profile loader resolves exports by default. Entries marked for separate development authorization require a positive `thematicActivation.hasSeparateAuthorization` decision. After updating live permissions, the Host can await `gis/revoke-thematic-tools` for the affected Agent to revoke the selection and release the mounts.

Set `GIS_DOCTOR_SNAPSHOT` to the absolute path of an atomically published `gis-doctor --json` report for the profile. The bridge uses its modification time and the configured TTL, which defaults to 60 seconds. Discovery exposes no expired readiness value. MCP tools require a profile allowlist and a live registration. Skill visibility follows the workbench model allowlist and native skill invocation policy.

When discovery is cancelled, the bridge waits for the skill query to finish and the doctor file to close before reporting cancellation. Unloading the discovery plugin waits for this cleanup.

The bridge projection records the event positions of its selections. Revocation replaces only those messages still present on the Session surface. Replay rebuilds these positions from the log.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The logged `GIS workspace context` message lists current resources and capabilities.

#### Token effect

The manifest covers up to eight of 24 candidate files within 4,096 UTF-8 bytes.

#### KV Cache effect

Unchanged visible revisions add no message. Revocation starts a fresh tool series.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
