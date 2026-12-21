---
kind: upgrade-guide
description: Web uses gis-core and refuses sessions that selected removed general presets.
---

# Move work to a GIS profile

English | [中文](guide.zh.md)

## Change

Web now starts with `gis-core`. GIS profiles reject `standard`, `minimal`, `ptc` and `cordis` with `agent-preset/not-found`. Session history keeps the original selection. Browser and computer automation, SSH, LSP, general preset skills, Office conversion and the Python Office helpers have been removed. Read-only document, spreadsheet and PDF previews remain available.

GIS catalog queries now identify the package set by the SHA-256 digest of the manifest digests. The previous value identified a Git commit.

Preview attribution and project links now require audited producer receipts. Previously a matching path or tool name could suffice for some local links. Historical v1 receipts remain readable.

GIS workflows reject incomplete spatial declarations, unpinned asset mutations and monitor limits above five. GIS Workflow Remote reports graph and evidence views. Hardware and shared reservations move to `getHardwareStatus`. Workflow receipt exports now reject partial runs. New RO-Crates replace the `receipt` hash evidence label with `recorded-at-execution`. Batch workflows reject credential columns in composite keys, input slot mappings and output templates.

The published `vector.reproject` and `map.produce` declarations have new schema digests. A saved plan or discovery label that pins either previous digest must be refreshed before it can use the updated declaration.

## Migration

1. Remove references to the retired plugins and preset rows from your profile’s `cordis.patch.yml`. Clear a retired `agent-preset-registry.config.selectedDefault` and remove calls to `download_office()` and `deepseek_harness.office` from SDK integrations.
2. Select `gis-core` or the appropriate GIS profile and start a new session. Copy the required inputs from the old session without editing its log.
3. Check that the new session uses the selected GIS preset. Resuming an old selection must report its ID and require migration.
4. Update catalog readers to accept 64 hexadecimal characters in `source.packageBaseline` and check `source.toolSource` for `static`. Regenerate the catalog with `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py` and repeat with `--check` to confirm it matches.
5. Check the producer’s `package.json` for its `dshGis` receipt profile and applicable grants. For missing evidence, run an approved tool with a new output path and verify its call ID and hash before repeating `project.associate`. Keep the original Session unchanged.
6. Read runtime counters and evidence through `gisWorkflowDag.getRunSnapshot` and poll `getHardwareStatus` for sandbox readiness and shared reservations. Remove any `gisWorkflowResources` provider from the profile. Use the shared per-user ledger or override `GIS_RESOURCE_BROKER_DB` consistently. A reservation made from another connection to that database should appear after the next refresh.
7. Review `gis-workflow.v2.json`. Set `declaredCrs` and `declaredUnit` on spatial sources, pin `assetSnapshotDigest` for activation and rollback, and specify either `params.targetGeneration` or `params.targetDigest` for rollback. For `gis.asset.activate`, replace version strings in `params.selector` with the installed pack’s 64-character lowercase SHA-256 `packDigest` from `gis.asset.list`. Set `maxMonitorProposals` to 0–5 in `cordis.patch.yml`. Validate the draft and approve the new digests.
8. Use `listStepReceipts` or `getStepReceipt` during execution. Confirm `verifyRunReceiptChain` succeeds before calling `exportRunReceipts`.
9. Accept both labels in `ro-crate-metadata.json` readers. Check `hashEvidence` for `measured-at-export` before relying on a file hash as execution evidence.
10. In `params.batch`, change `keyFields`, `sources.*.inputs` and `outputs` to reference public columns. Validate the draft again before approving the new revision.
11. In a local `gis-agent-tool-discovery.config.labels` override, refresh any pinned `schemaSha256` for `vector.reproject` from the shipped `gis-core` configuration. Reselect affected calls in saved plans, validate them against the current declarations and approve the new revision before execution.
