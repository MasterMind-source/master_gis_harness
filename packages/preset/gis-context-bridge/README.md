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

For authorized Sessions, the pre-step hook adds verified RPC selection snapshots as data in a logged context message. User text and attachment names cannot supply these snapshots.

Before the first model request, the bridge logs a workspace manifest with the active profile, packs, tool tiers, invocable skills and authorized files. The default source checks the workspace root and direct files in `assets/` and `inputs/`. The preview service supplies available first-layer geometry, CRS, raster band count and bounds. Missing fields are unknown. Deployments can supply Session-specific candidates, observations and grants.

The revision covers file versions, visible metadata, enabled packs, admitted schemas and skills. Changes replace earlier bridge messages on the model surface. The log retains the original events. Access failures produce a refusal without paths.

When packs declare thematic tools, `gis_set_active_tools` takes the complete desired list of deferred names. The bridge loads approved library modules on demand for the requesting Agent and offers the tools from the next step. An empty list dispatches `gis/revoke-thematic-tools` to stop new calls immediately and wait for calls already running to finish.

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
