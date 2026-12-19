---
kind: upgrade-guide
description: The GIS launcher requires a newly signed balanced release with separate QGIS and professional cartography packs.
---

# Replace the signed GIS pack set

English | [中文](guide.zh.md)

## Change

The launcher verifies a complete balanced release against the pack declarations in its configured checkout. The release includes `gis-pack-qgis` and `gis-pack-cartography-pro`. QGIS Processing belongs to the QGIS pack. The saved choice `gis-pack-cartography` resolves to the professional suite.

## Migration

1. Build and sign a fresh balanced release using the [pack tooling](../../../../scripts/gis-pack/README.md), or obtain the complete signed release for the updated checkout.
2. Stop the launcher and update `checkout` and `directory` in `policy.json` to the matching checkout and balanced release. Keep the independently trusted Ed25519 public key in `publicKey`.
3. Select a saved instance and run `verify`. Select `gis-pack-qgis` for instances that need QGIS Studio or Processing. Configure the approved backend before using Processing.
