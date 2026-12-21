---
description: "Install and verify data-only GIS asset packs and pin dataset profiles and processing recipes by snapshot digest."
kind: package-reference
---

# GIS asset registry

English | [中文](README.zh.md)

## Summary

Install data-only GIS asset packs, select active versions, and roll back to an earlier active set. TypeScript callers and Python workers can use one snapshot digest to pin the same manifests and bytes while activation proceeds.

## Table of Contents

- [Cordis configuration](#cordis-configuration)
- [Import and activation](#import-and-activation)
- [Read a pinned snapshot](#read-a-pinned-snapshot)
- [Assets tab](#assets-tab)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="cordis-configuration"></a>
## Cordis configuration

Mount `@deepseek-ai/dsh-gis-asset-registry` with the `tools` service. The config requires an absolute private registry `root` and a distinct absolute `importRoot` for operator-staged input. Each tool import names a subdirectory of `importRoot` and lists its exact files. Keep that staging area under operator control while an import runs.

The GIS workbench mounts the Host registry and its client when `GIS_ASSET_ROOT` and `GIS_ASSET_IMPORT_ROOT` name those directories. The launcher forwards those variables to its workbench process. A compiled pack overlay can also supply the same config under `gis-asset-registry`. Leave both variables unset to omit the tab and tools in a deployment with no registry configuration.

The optional `builtins` config contains `profiles` and `recipes` maps keyed by asset ID. Each entry declares an absolute `path` and the lowercase SHA-256 `sha256` of the shipped file. Give both readers the same IDs and hashes. Paths refer to the filesystem visible to each reader.

<a id="import-and-activation"></a>
## Import and activation

Construct `AssetRegistry` with a private registry directory on a POSIX filesystem. Registry operations use the GIS host Python executable selected by `GIS_HOST_PYTHON`, which defaults to `/usr/bin/python3`. The filesystem must support advisory `flock`, same-filesystem rename, and directory `fsync`.

Pass `installPack` a pack ID, version, kind, source directory and exact list of relative files. The supported kinds are `symbol-pack`, `rule-pack`, `dataset-profile`, `recipe` and `template`. Use lowercase IDs and versions and forward slashes in file paths. Each pack can contain up to 512 files, 8 MiB per file and 64 MiB total. The active set supports 128 packs. Reinstalling identical bytes verifies the stored pack. Changing an installed version's contents requires a new version.

Use `readLibraryTemplate(id)` to read an official QML style, QPT layout, SVG symbol or JSON rule template from the [GIS library index](../../../lib/index.json). It verifies the file size and SHA-256 and returns the bytes with their filename, version and pack kind. To pin a template in a registry snapshot, stage those bytes in a dedicated import directory, install them using the returned metadata, and activate the installed pack. A library read leaves the active snapshot untouched.

The registry admits JSON, YAML, XML-based formats, plain text, Markdown, CSV, PNG and WebP. YAML directives, explicit tags, anchors and aliases are refused. Expat checks UTF-8 XML 1.0 and rejects document type declarations, processing instructions and active content. Links in XML are limited to local fragments. Use SVG presentation attributes or inline declarations with local fragment URLs. Files that fail admission raise `AssetRegistryError` with a diagnostic code and, where applicable, a file path.

`activatePack` accepts an installed version or full pack digest. `rollback` selects the immediately preceding activation by default and accepts an earlier generation or snapshot digest. Each rollback publishes a new generation. `uninstallPack` accepts the same selection as activation, with omission selecting all versions of the pack. Uninstalling an active pack requires `forceDeactivate: true`. The registry publishes deactivation before removing installed payloads. Historical snapshots retain their own bytes. Rolling back can therefore restore an uninstalled pack in the active set. `listPacks` exposes separate `installed` and `active` flags for this case. Workflow activation and rollback compare the approved `assetSnapshotDigest` under the writer lock. On `ASSET_SNAPSHOT_DRIFT`, review the current snapshot and renew approval. Workflow rollback requires exactly one of `targetGeneration` and `targetDigest`.

<a id="read-a-pinned-snapshot"></a>
## Read a pinned snapshot

Use `getActiveSnapshot` to pin an `assetSnapshotDigest` once per request. Pass that digest to TypeScript's `AssetSnapshotResolver.open(root, digest, builtins)` and Python's `AssetSnapshotResolver(root, digest, builtins)` in `host/resolver.py`. Both read `snapshots/<assetSnapshotDigest>/snapshot.json` and verify the size and SHA-256 of selected snapshot files before parsing. A missing snapshot, invalid manifest or hash failure stops resolution. Builtin fallback applies only when the verified snapshot lacks the requested ID. Use `verifySnapshot` to verify the complete payload, including unexpected or missing files.

A `dataset-profile` or `recipe` pack declares one or more root-level `<id>.json` files. Subdirectories can hold supporting assets. Active packs of the same kind must supply distinct asset IDs. A snapshot manifest takes precedence over a builtin with the same ID.

`resolveDatasetProfile` and `resolve_dataset_profile` load existing `backend-profile.json` documents with their original fields. The shared schema requires `variant`, `python` and positive safe-integer `limits`, and preserves engine-specific JSON fields. The result carries `assetSnapshotDigest`, `profileId`, `source`, `sha256` and `profile`.

`resolveRecipe` and `resolve_recipe` return `assetSnapshotDigest`, `recipeId`, `source`, `sha256` and `recipe`. A recipe declares `schemaVersion` 1, an `engine` ID, an `algorithm` ID such as `native:centroids`, and a `parameters` map. Number and integer parameters require inclusive `min` and `max` bounds. Strings require inclusive `minLength` and `maxLength` bounds in Unicode code points. Boolean parameters accept JSON booleans. Each parameter may declare `required` and a valid `default`. Use `validateRecipeParameters` or `validate_recipe_parameters` to apply defaults and reject unknown, missing required or out-of-bounds values. Engine adapters own execution and algorithm admission.

Digested metadata uses UTF-8 compact JSON with one trailing LF and keys in schema order. The snapshot digest covers `schemaVersion, activePacks` in that order, with packs sorted by ID. Pack digests cover `schemaVersion, packId, version, kind, files` in that order, with files sorted by relative path. Snapshot pack entries carry fields `schemaVersion, packDigest, packId, version, kind, files`. File entries carry `path, sha256, size`. Version 1 uses ASCII identifiers and paths, with byte counts encoded as decimal integers. The digest is independent of activation generation.

The registry syncs immutable payloads and history before atomically replacing `active.json`. After a `PUBLICATION_UNKNOWN` error, re-read the active state before retrying. A `CLEANUP_FAILED` uninstall has removed the installed version from the registry and left private trash for cleanup. An uninstall interrupted after deactivation can be retried.

<a id="assets-tab"></a>
## Assets tab

Open **Assets** from the right sidebar guide. Enter a manifest using the pack fields and one relative file path per line. The Host runs the same path, schema and payload checks as the install tool and returns the refusal code and affected file where available.

The tab displays the active snapshot digest, generation, installed and active versions by kind, and the 50 most recent prior generations. Roll back using a listed generation or by entering an older generation or full digest. Deactivation targets the displayed version. Uninstall requires confirmation and explicit consent to deactivate an active version. Verify integrity reads every file in the selected snapshot.

The generated `gisAssetRegistry` Remote namespace is subject to Gateway access control for the Host-wide registry. Its inventory and verification responses contain metadata only. The tab refreshes inventory after attempted writes and blocks further writes when that read fails.

<a id="model-experience"></a>
## Model Experience

### Asset operations

#### What the model sees

The plugin registers `gis.asset.list`, `gis.asset.install`, `gis.asset.activate`, `gis.asset.rollback` and `gis.asset.uninstall`. List reports the captured generation, snapshot digest, pack states and verified profile and recipe summaries. Set `verify: true` to check the complete snapshot. Interactive activation accepts a version or pack digest in `selector`. Workflow activation requires the exact installed `packDigest` and checks the approved active snapshot under the writer lock. Rollback takes a prior generation or snapshot digest in `target`. Uninstall requires `forceDeactivate: true` when removing a selected active version. Successful tool results expose `gis.receipt.v2` facts in their structured value and rendered text.

#### Token effect

Each request includes the admitted tool definitions. Inventory results grow with the number of packs, profiles and recipes.

#### KV Cache effect

Changing the available tools changes the request prefix. Switching snapshots changes subsequent results while the tool definitions stay the same.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Snapshot retention is indefinite because workers may hold pinned digests. Storage grows with distinct active sets.
- Consumers enforce domain rules for profile extension fields and interpret admitted files as data. XML assets requiring DTDs, embedded stylesheets or external resources must be converted before import.

<a id="dev-note"></a>
### Dev Note

The TypeScript and Python readers both count Unicode code points when enforcing recipe string limits.
