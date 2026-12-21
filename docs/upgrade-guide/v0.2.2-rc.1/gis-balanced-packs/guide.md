---
kind: upgrade-guide
description: The GIS launcher requires a newly signed balanced release with separate QGIS and professional cartography packs.
---

# Replace the signed GIS pack set

English | [中文](guide.zh.md)

## Change

The launcher verifies the runtime and balanced packs with a separately built publisher pin. Desktop rejects unsealed directories. Developer packs require explicit selection. QGIS Processing belongs to `gis-pack-qgis`. The saved choice `gis-pack-cartography` resolves to `gis-pack-cartography-pro`.

## Migration

1. Build, stage, sign, verify and install a release with the [pack tooling](../../../../scripts/gis-pack/README.md). Append `--include-dev` to `stage` if needed.
2. Rebuild desktop with `GIS_LAUNCHER_BUILD_SHA256` set to the digest printed by `release-build`. Point `GIS_LAUNCHER_TRUSTED_DIR` at the matching read-only launcher.
3. Stop the launcher. Remove `checkout`, `publicKey` and `trustDomain` from `policy.json`. Set `directory` to the absolute path returned by `install`.
4. For existing extension logs, reconcile the latest independently retained checkpoint first. Copy the verified `.floor` into independently protected `.gis-revocation-pins` under the log parent. Name it with the lowercase SHA-256 hex digest of the UTF-8 log filename. Use directory mode `0700` and file mode `0600`. Keep access disabled if reconciliation fails.
5. Select a saved instance and run `verify`. Select `gis-pack-qgis` for instances that need QGIS Studio or Processing. Configure the approved backend before using Processing.
