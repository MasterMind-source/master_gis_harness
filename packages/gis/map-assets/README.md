---
description: "Publish static SVG symbols from GIS asset packs, builtin defaults and a verified Mapbox Maki archive."
kind: package-bundle
---

# Mapbox Maki map assets

English | [中文](README.zh.md)

## Summary

Publish static SVG symbols from GIS asset packs, builtin defaults and a verified Mapbox Maki archive.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-map-assets@0.1.0` registers `map.assets.import_maki`. It imports authentic, static SVG point-of-interest symbols from a pinned Maki release.

## Deploy and invoke

The result includes `output.path`, `output.sha256` and `output.sizeBytes` for `manifest.json`. Check every other published file against `receipt.json`.

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Enable the bundle with a canonical absolute `workspaceRoot` and a list of `inputs` containing the approved relative `path` and `sha256`. Place the [original Maki 8.2.0 archive](https://registry.npmjs.org/@mapbox/maki/-/maki-8.2.0.tgz) in `assets/`, create `runs/` and enable workspace writes. The supported archive digest is `f6e59156521117c311c0e73a6aeef8d5039daea9c7fbe1ff9264e18a3ebec87f`.

```json
{"input":"assets/maki-8.2.0.tgz","symbols":["hospital","airport","harbor"],"output":"runs/transport-symbols"}
```

Omit `symbols` to import all 215 icons. Use exact symbol identifiers without the `.svg` suffix. Output includes the original SVG bytes, the upstream `LICENSE.txt`, `manifest.json` and a versioned `receipt.json`. The manifest records per-symbol source, release, revision, author, license, redistribution and dimensions. Maki uses CC0-1.0. [Maki project](https://github.com/mapbox/maki) · [CC0 legal code](https://creativecommons.org/publicdomain/zero/1.0/legalcode)

The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library tar and XML readers, Bubblewrap and GNU coreutils. The isolated offline worker verifies source identity and accepts 15×15 static SVG paths. Input is limited to 1 MB and 300 archive entries, with a 30-second deadline. The tool publishes to a new directory and waits for worker exit when cancelled.

### Resolve symbols from asset packs

Enable `gis-asset-registry` and set `registryRoot` to the registry's canonical root for pack access. `map.assets.resolve_symbols` captures the active snapshot per invocation. Supply `assetSnapshotDigest` to select a retained snapshot. Workflow pins take precedence and a conflicting argument fails. Without a registry, the tool resolves the builtin `point`, `line` and `polygon` shapes.

```json
{"symbols":["point","transport:icons/station","@builtin:polygon"],"output":"runs/symbols"}
```

Use case-sensitive paths relative to a symbol pack, with the SVG extension omitted. A qualifier selects one pack. Unqualified names prefer the first matching active symbol pack in ascending pack ID order, followed by builtins. Only selected indexed SVG files enter the offline worker. It independently verifies the snapshot digest and file hashes and admits a static SVG subset with Expat. Maximum selection is 256 symbols, each up to 12,000 bytes. See `manifest.json` for each published file and its pack digest and `receipt.json` for `gis.receipt.v2` facts and file hashes.

## Dev Note

None.

## Model Experience

### Maki asset import

#### What the model sees

`map.assets.import_maki` returns collection and license metadata, imported symbol names and references to the asset manifest and receipt.

#### Token effect

One tool declaration and the selected symbol names enter the context. SVG geometry stays in the workspace. Snapshot resolution adds one declaration and returns selected file references, the snapshot digest and verified counts.

#### KV Cache effect

Each invocation appends a tool result to Session history. Enabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- Snapshot exports accept static SVG geometry, groups, and titles or descriptions. Stylesheets, links, referenced resources, animation and other active content are refused. Publication verifies bytes and format. Cartographic and licensing suitability depend on the selected pack.
