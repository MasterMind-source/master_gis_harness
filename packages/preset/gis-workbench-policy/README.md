---
description: "Native tool execution boundary for GIS workbench presets."
kind: package-reference
---

# GIS workbench policy

English | [中文](README.zh.md)

## Summary

Native tool execution boundary for GIS workbench presets.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The workbench preserves native v2 cards returned directly or under `evidence`. For [supported older results](../../gis/plugin-catalog/src/native-facts.ts), it appends `workbench`, `receiptVersion`, `verifiedFacts` and `deliveryCard` to the rendered tool message. These fields consume context tokens. The original tool value and catalog grants stay unchanged. Delivery requires separate authorization.

The v1 reader continues to accept original map and raster algebra results. Composite calls require a matching v2 card.

The preset checks workspace roots and read-only tool access before dispatch. Only developer profiles can enable source trials with `authoring`.

For workflow calls the guard also checks catalog ownership, read or write permissions and the declared workspace or Session authority. Workspace paths must be relative and cannot traverse parent directories or symbolic links. Asset import tools enforce the separate operator-configured import root. Workflow tools require a grant from a live workbench guard.

## Dev Note

With `authoring` enabled, the preset binds an available Host `gisExtensionAuthoring` provider through `bindWorkbench(scope)`. Its disposer runs when the provider or preset unloads. The preset also supplies the offline source trial.

`producerReceiptV1` reads historical native formats. `producerReceipt` also accepts `gis.receipt.v2` and recomputes the facts and delivery card from the recorded readback. The reader checks invocation identity and status for each format. Callers supply authorized companion bytes for graph construction, access summaries with arc intervals and mesh summaries without invocation IDs. Unknown producers, ambiguous pairs and inconsistent cards fail verification. Consumers still verify current file bytes. `GisErrorTaxonomy` gives caller guidance and limits watchdog actions.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-gis-workbench-policy` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
