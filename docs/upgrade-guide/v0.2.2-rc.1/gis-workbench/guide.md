---
kind: upgrade-guide
description: Web defaults to gis-core and rejects sessions using removed presets.
---

# Move work to a GIS profile

English | [中文](guide.zh.md)

## Change

Web defaults to `gis-core`. GIS profiles reject `standard`, `minimal`, `ptc` and `cordis` with `agent-preset/not-found`. Session history retains the selection. Browser and computer automation, SSH, LSP, general preset skills, Office conversion and Python Office helpers are gone. Read-only document, spreadsheet and PDF previews remain.

The GIS catalog identifies packages by the SHA-256 of manifest digests, replacing the Git commit.

Preview attribution and project links require audited producer receipts. Matching paths or tool names alone no longer suffice. Readers accept v1 receipts.

GIS workflows reject incomplete spatial declarations, unpinned asset changes, monitor limits above five and partial receipt exports. Workflow Remote separates graph and evidence queries from hardware and reservation queries. Batches reject credential columns in composite keys, input mappings and output templates. RO-Crate replaces `receipt` with `recorded-at-execution` for hash evidence.

Schema digests changed for `vector.reproject` and `map.produce`. Saved plans and discovery labels with old pins need updating.

## Migration

1. Remove retired plugins, preset rows and obsolete `agent-preset-registry.config.selectedDefault` values from `cordis.patch.yml`. Remove SDK calls to `download_office()` and `deepseek_harness.office`.
2. Start a new session with `gis-core` or another GIS profile. Copy required inputs. Preserve the original log.
3. Verify the new preset. Resuming a retired selection must identify it and require migration.
4. Accept 64 hexadecimal digits in `source.packageBaseline`. Verify `source.toolSource` equals `static`. Regenerate with `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py`, then repeat with `--check`.
5. Check the producer’s `dshGis` receipt profile and grants in `package.json`. If evidence is missing, run an approved tool against a new output path. Verify call ID and hash before retrying `project.associate`.
6. Read counters and evidence via `gisWorkflowDag.getRunSnapshot`. Poll `getHardwareStatus` for sandbox readiness and shared reservations. Remove the `gisWorkflowResources` provider. Share the per-user ledger or set `GIS_RESOURCE_BROKER_DB` consistently. Verify another connection’s reservation appears on refresh.
7. In `gis-workflow.v2.json`, set spatial sources’ `declaredCrs` and `declaredUnit`. Pin `assetSnapshotDigest` for activation and rollback. Rollback requires `params.targetGeneration` or `params.targetDigest`. For `gis.asset.activate`, replace versions in `params.selector` with the installed pack’s `packDigest` from `gis.asset.list` (64 lowercase SHA-256 hex digits). Set `maxMonitorProposals` to 0–5 in `cordis.patch.yml`. Validate and approve updated digests.
8. During execution use `listStepReceipts` or `getStepReceipt`. Require successful `verifyRunReceiptChain` before `exportRunReceipts`.
9. Accept both labels in `ro-crate-metadata.json`. Exclude hashes with `hashEvidence` set to `measured-at-export` from execution evidence.
10. Use public columns for `params.batch` entries `keyFields`, `sources.*.inputs` and `outputs`. Revalidate before approving the revision.
11. Refresh local `gis-agent-tool-discovery.config.labels` overrides for `vector.reproject` using the shipped `gis-core` value of `schemaSha256`. Reselect affected calls in saved plans, validate against current declarations and approve before execution.
