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

## Migration

1. Remove references to the retired plugins and preset rows from your profile’s `cordis.patch.yml`. Clear a retired `agent-preset-registry.config.selectedDefault` and remove calls to `download_office()` and `deepseek_harness.office` from SDK integrations.
2. Select `gis-core` or the appropriate GIS profile and start a new session. Copy the required inputs from the old session without editing its log.
3. Check that the new session uses the selected GIS preset. Resuming an old selection must report its ID and require migration.
4. Update catalog readers to accept 64 hexadecimal characters in `source.packageBaseline` and check `source.toolSource` for `static`. Regenerate the catalog with `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py` and repeat with `--check` to confirm it matches.
5. Check the producer’s `package.json` for its `dshGis` receipt profile and applicable grants. For missing evidence, run an approved tool with a new output path and verify its call ID and hash before repeating `project.associate`. Keep the original Session unchanged.
