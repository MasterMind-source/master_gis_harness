---
kind: upgrade-guide
description: GIS profiles load library tools only when an agent selects them.
---

# Activate GIS library tools on demand

English | [中文](guide.zh.md)

## Change

GIS profiles previously mounted some domain tools at startup. The default `gis-core` profile now mounts none of the 88 library entries. Domain profiles and packs can declare those tools for on-demand use. The selection belongs to the agent and takes effect on its next model step.

Exact discovery could previously report availability for a chart or scientific extension based on CPU readiness. OCI chart and explicit `sci` extension lookups now return `unknown` while scientific image readiness is unverified. A degraded or blocked OCI sandbox yields `unavailable` for those lookups. Explicit `sci` extensions also return `unavailable` in native mode.

## Migration

1. Find the required plugin and its owning pack in [`lib/index.json`](../../../../lib/index.json). Choose a profile or pack that declares the tool and keep its required local engine and inputs configured.
2. Remove static rows for those library plugins from local `cordis.patch.yml` overrides. Select the canonical tool names through `gis_set_active_tools` and confirm that the tools appear on the next step.
3. For GeoAI or extension authoring, use an explicitly authorized developer profile or pack. Follow the [GIS operations guide](../../../gis/operations.md#activate-domain-tools).
4. In consumers of `gis_discover_capabilities`, handle `unavailable` as a runtime refusal and read `runtime.reasonCode` for the cause. Verify that exact chart and `sci` extension lookups with a ready CPU-only OCI probe return `unknown` with reason `scientific-image-unverified`.
