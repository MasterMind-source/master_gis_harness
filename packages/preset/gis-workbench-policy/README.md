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

<a id="public-dataset-download"></a>

### Public dataset download

`publicDatasetDownload.timeoutMs` opts into the host-side `gis_public_dataset_download` and sets the transfer deadline in milliseconds. The independent `publicDatasetDownloadPolicy` defaults to `bounded-auto` for eligible downloads. An explicit `ask` in the preset or launcher policy requires `allowed-once` for the URL, workspace path and byte limit. LiveShare viewers cannot invoke the tool or grant approval. In `ask` mode, a disabled approval prompt returns `PERMISSION_DENIED` with bilingual guidance. Wait for the user to enable approval before requesting it again.

The tool uses [public-only HTTPS](../../web/web-fetch-http/README.md#use-this-package) and accepts `.csv`, `.tsv`, `.json`, `.geojson`, and `.txt` with matching content types. It publishes the file and its JSON sidecar under `downloads/public/` without following symlinks or overwriting either destination. Limits are 8 MiB per file, 64 MiB per workspace including sidecars and temporary files, and two concurrent transfers per workspace.

The tool creates missing parent directories only after the download passes validation. If publication fails, rollback removes the temporary files and any dataset or sidecar file published by this download. Rollback preserves all parent directories, including those created for the download. Unloading the preset cancels active downloads and waits for their file operations and rollback to finish.

The result and sidecar record `untrusted: true`, a notice on handling downloaded data, the source and final URLs, the content type, the byte count, the download time, and the SHA-256 digest. Use downloads as data only and verify source authority independently. Supply the returned workspace path and SHA-256 to [`map.statistics.chart`](../../gis/map-statistics/README.md#usage) to check byte integrity before rendering supported CSV, JSON, or GeoJSON inputs.

## Dev Note

With `authoring` enabled, the preset binds an available Host `gisExtensionAuthoring` provider through `bindWorkbench(scope)`. Its disposer runs when the provider or preset unloads. The preset also supplies the offline source trial.

`producerReceiptV1` reads historical native formats. `producerReceipt` also accepts `gis.receipt.v2` and recomputes the facts and delivery card from the recorded readback. The reader checks invocation identity and status for each format. Callers supply authorized companion bytes for graph construction, access summaries with arc intervals and mesh summaries without invocation IDs. Unknown producers, ambiguous pairs and inconsistent cards fail verification. Consumers still verify current file bytes. `GisErrorTaxonomy` gives caller guidance and limits watchdog actions.

For `map.produce_cartography`, `producerReceipt` accepts only the native v2 result. Pass authorized `production.json` bytes as the fifth argument to verify the current manifest. Receipt lookup alone grants no member access.

## Model Experience

### Session context

#### What the model sees

With downloads enabled, the model sees `gis_public_dataset_download` and receives `relativePath`, `sourceUrl`, `finalUrl`, and `sha256` on success. The result carries metadata and leaves the dataset bytes in the workspace.

#### Token effect

The enabled tool declaration and rendered result metadata consume context tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
- Safe dataset publication requires a Linux host with procfs. Other hosts report `UNSUPPORTED_HOST`.
