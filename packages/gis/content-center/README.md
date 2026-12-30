---
description: "Session inventory and controlled actions for the GIS workbench content center."
kind: package-reference
---

# GIS content center

English | [中文](README.zh.md)

## Summary

The content center lets the Host owner review six categories of GIS content in a Session. Each item shows its source, trust domain, health, diagnostic reason when available, lifecycle states, and when a change takes effect.

## Table of Contents

- [Workbench composition](#workbench-composition)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="workbench-composition"></a>
## Workbench composition

The Web bundle mounts both entries when the profile includes a GIS workbench bundle. The generic DSH plugin manager is disabled in that composition. The package accepts no configuration fields. Host and Client code share the inventory and operation data types exported from `@deepseek-ai/dsh-gis-content-center/types`.

Search all 20 deployment packs, five agent presets, and built-in GIS capabilities by task, domain, or tool. Filter by mount status or Doctor health. Open a card for its tools, prerequisites, and applicable Doctor reports. Health is unknown when Doctor has no applicable observation.

The Session header reports degraded or blocked Doctor capabilities and opens the content center in the right sidebar. Expand **Deployment information** for the full revision and tier diagnostics. Refresh after deployment or lifecycle changes. The pane identifies unavailable categories and keeps the previous inventory visible if a refresh fails.

Use the Launcher’s pack switch to restart a deployment with different packs. Choose an available agent preset before starting the first turn or stage eligible Lib tools for the next turn of an idle Session.

Select Lib tools for the next turn, inspect asset packs, rescan workspace skills under the existing allowlists, and reconnect or disconnect MCP connectors. Open the Assets tab to change asset activation or installation. Session grants are read-only. Developer authoring is shown when the trial tool is available to the Session in its writable workspace, including when GeoAI Lab is absent.

An extension action puts the target and current snapshot in an unsent chat draft. Review and send the draft to request `gis_extension_manage`, then decide whether to approve its tool call.

<a id="model-experience"></a>
## Model Experience

### Inventory types

#### What the model sees

The `apply` entries register no tools, prompts, or model context. A submitted extension draft reaches the model as a user message.

#### Token effect

Mounting the package adds no model tokens.

#### KV Cache effect

Mounting the package leaves the request prefix unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The inventory reflects the last completed read. Extension action drafting requires an empty chat composer.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Run `node packages/gis/content-center/scripts/project-catalog.mjs` after changing pack or preset declarations, Launcher card copy, or the Doctor capability specification. A workbench action can open a pack in the same Session with `sidebarRight.openTabIn(sessionId, "gis-content-center", { params: { packId } })`. Supply the exact Launcher pack ID from capability guidance. The pane looks it up in the current inventory and opens its details.

</details>
