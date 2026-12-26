---
kind: upgrade-guide
description: "The GIS launcher now requires explicit vision model approval for image requests."
---

# Approve GIS image requests

English | [中文](guide.zh.md)

## Change

Previously, any priced model could receive images through the GIS proxy. The proxy now rejects images unless the operator approves the exact model. Text requests keep their existing policy. Readers predating the [map review event](../../../persistence-changes/2026-12-27-map-semantic-qa.md) cannot reopen Sessions containing it.

## Migration

1. To allow images, add the exact model ID to `visionModels` in the launcher's `policy.json` and supply its full tariff in `rates`. For map review, also configure the [Host limits](../../../../packages/gis/launcher-core/README.md#host-policy).
2. Restart the entire launcher and use a current Session reader. Request `map.produce_cartography` with `semanticQa.enabled` and check `selectedBundle` and either `semanticCritiqueSha256` or `semanticQaSkippedReason` in the manifest.
3. Regenerate older visual QA receipts that lack label retention or layout integrity measurements before workflow reuse. Preserve the original files and use a new output directory.
