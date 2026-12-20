---
description: "Render a trusted QGIS project offscreen, identify features and exchange cartography documents."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-qgis-studio

English | [中文](README.zh.md)

## Summary

QGIS Studio renders a Session’s saved project as PNG and identifies features at displayed pixels. The layout bridge exchanges QML, SLD and QPT documents with cartography plugins. Preview edits stay in memory. Desktop edits use a private project copy that the Host can commit or discard.

## Table of Contents

- [Configuration](#configuration)
- [Rendering and selection](#rendering-and-selection)
- [Cartography](#cartography)
- [Desktop handover](#desktop-handover)
- [Desktop streaming](#desktop-streaming)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Configuration

The bundle starts disabled. Mount the primary entry for `gis-qgis-studio` and `./layout-bridge` for `gis-qgis-layout-bridge`. Both entries require the native tool registry. The bridge also requires Studio.

To allow tool opens, set Studio’s `trustedRoots` to canonical absolute paths of reviewed workspaces. The list defaults to empty. The Session directory must equal or lie under one of these roots. The defaults for `python` and `timeoutMs` are `/usr/bin/python3` and 15000. Grant only trusted workspaces because tools can open their projects and commit desktop edits.

The Host calls `ctx.gisQgisStudio.open(sessionId, binding)` with an approved absolute `workspaceRoot`, relative `projectPath` ending in `.qgz`, absolute PyQGIS interpreter `python`, positive per-request `timeoutMs` and nonnegative `initialRevision`. Optional `assets` maps approved IDs to trusted documents with a `format` and XML `document`. Only open reviewed projects, data sources and documents. The private process profile isolates settings and caches but provides no OS sandbox for untrusted projects.

## Rendering and selection

Use the `open` action of `gis.qgis.handover` with a Session-relative `projectPath`. Pass the returned `projectRevision` and a `view` to `render`. Pass the resulting revision and `requestSeq` with a `pixel` to `pick`. The result contains a feature identity or null in `selection`. Open the same `.qgz` in [data preview](../data-preview/README.md) to see the current frame and attach a selection. Use `close` to stop the workers and release the lock. Uncommitted changes are lost.

Call `render({ width, height, extent })` on the returned worker. Each side accepts 1–4096 pixels. Supply west, south, east and north in project coordinates. Display the returned PNG with its actual extent, `projectRevision` and `requestSeq`. A newer render or edit supersedes older frames. Discard a `STALE` result and use the latest frame.

Pass that frame and a top-left pixel `{ x, y, layerId? }` to `pick`. Studio returns the nearest feature within four pixels on the first matching visible vector layer, or null. Send the hit through `qgisClickBack` in [data preview](../data-preview/README.md). The Host checks revision, layer ID, data digest and feature IDs at attachment and submission.

## Cartography

Use `ctx.gisQgisLayoutBridge.current(sessionId, workspaceRoot)` to access the same project. `inspect()` returns ordered layer metadata, page dimensions in millimetres and map frames. `exportDocument` reads a layer’s QML or SLD or a layout’s QPT. `importDocument` accepts a trusted document and a target layer ID or new layout name at the inspected revision.

`sync` changes layer visibility or order, applies an approved style, adds a template or updates a named map frame’s layers and extent in its own CRS. A successful edit increments the revision. Inspect again after a refusal or process loss.

Set `registryRoot` to the asset registry’s canonical absolute path to resolve QML and QPT during each edit. Use `assetId` or `asset_id` with a filename stem such as `streets` or a qualified ID such as `survey:styles/streets`. An unpinned reference uses the active snapshot. `version` selects the latest committed snapshot containing that asset version. `snapshotDigest` or `snapshot_id` selects an exact committed snapshot. Inspection reports the applied `style_asset` or `template_asset` with its snapshot and file digests. Set `replace: true` to update a named layout. Use `renderLayout(layoutId, revision)` or the bridge’s `render` edit to render the current first page. Registry templates support static map, text, legend, scale and shape items.

## Desktop handover

Use a writable local filesystem with POSIX `flock`. The Host keeps the descriptor for `<project>.qgz.studio.lock` from open through close, including Qt restarts and replacement of the saved file. A second writer receives `LOCK_CONFLICT`. Leave the lock file in place after close. It retains the generation counter. The kernel releases ownership when the last descriptor closes, including after a Host crash.

Call `beginModeAHandover(sessionId)` on Studio. It drains queued requests and refuses a dirty preview with `DIRTY_PROJECT`. A clean preview moves through `handing_over` to `mode_a`. Only the Host receives `privateCopyPath`. All preview calls, including edits through existing worker references, are suspended during handover and desktop editing.

Bind desktop access to the returned `LeaseKey` fields `sessionId`, `projectId` and `leaseGeneration`. Check all three against `lease(sessionId)` and require `mode_a` for every connection. Subscribe with `onLeaseChange(listener)`, revoke access on departure from `mode_a` or close, and dispose the subscription on teardown. Save desktop changes before commit. Studio stops its managed editor before reading or deleting the copy. Stop any external editor yourself.

`commitModeAHandover(key)` flushes a candidate in the saved project directory, checks the ZIP and XML, then loads it in PyQGIS. It compares the saved SHA-256 to `baseSha256`, replaces the project by rename and syncs the parent directory. `abortModeAHandover(key)` discards the copy and checks the original digest. Both reload Mode B and advance `projectRevision` on success. Commit also returns `newSha256`.

An invalid copy or `CAS_CONFLICT` leaves the saved file untouched. Abort to discard the copy. If the original changed, abort blocks preview access. On `WRITE_UNKNOWN`, stop editing and verify the saved file. Reopening after an interrupted publication requires a digest matching the recorded original or candidate. Studio never replays the write.

## Desktop streaming

Call `studio.modeA.probe()` before handover. Mode A needs `Xvfb`, `qgis` and either `xpra` or both `x11vnc` and `websockify`. Discovery uses PATH unless the plugin's `helpers` object supplies absolute paths by executable name. Missing programs yield `available: false`, `missingHelpers` and `reason: "MISSING_HELPERS"`. Starting then raises `MODE_A_UNAVAILABLE` with the probe result as its cause. Mode B and manual handover remain available.

After `beginModeAHandover`, pass the returned lease to `await studio.modeA.start(lease)`. Studio copies relative local layers under the private workspace, starts QGIS on a dedicated display with a fresh profile and waits for the helper's Unix socket within `timeoutMs`. Discovery checks executables only. If launch fails with `MODE_A_FAILED`, abort the handover and check helper options and layer paths before retrying.

The `mode_a_probe` tool action checks helpers before handover. After `begin`, the authenticated owner page calls `gisDataPreview.qgisDesktop` with the Session ID, action, project ID and lease generation, first for `mode_a_start` and then for `mode_a_ticket`. The service dispatches both actions through the tool registry. Only the parent page receives the `ticket` containing the single-use protocol. Both actions require a live owner, a desktop lease and the necessary helpers.

On Web profiles Studio registers `/api/gis/qgis-studio/desktop` with the Web server. From an authorized Host operation call `studio.modeA.gateway.mint(lease, invocation.peer)` for the owning Session. Each ticket replaces the previous unused one and expires after `ticketTtlMs` (default 15000, maximum 60000). The upgrade requires the exact listener origin, authenticated owner Peer, Session ID, project ID and live lease generation. Leaving desktop mode, changing generation or closing the project revokes tickets and disconnects streams.

The parent page opens `new WebSocket(ticket.url, ticket.protocols)`. Keep the single-use protocols out of logs and frame content. Apply `ticket.viewer.headers` to the viewer HTML response and set the iframe's `sandbox` and `referrerPolicy` from the descriptor. The frame has an opaque origin and cannot connect directly. Pass binary frames through a dedicated MessagePort. The embedding application supplies the viewer for the returned `backend` (`xpra` or `vnc`).

## Dev Note

One persistent offscreen subprocess runs synchronous painter jobs and feature queries on the Qt main thread. Each worker uses a private home, XDG directories, temporary directory and QGIS profile. A crash invalidates prior frames and triggers one automatic reload of the saved file after successful use. Unsaved edits are lost. Check `recoveryError` and inspect again if reload fails. Await `ctx.gisQgisStudio.close(sessionId)` before replacing the worker. Closing waits for process exit and directory removal.

## Model Experience

### Project tools

#### What the model sees

`gis.qgis.inspect` and `gis.qgis.sync` return project, layer and layout metadata. `gis.qgis.handover` returns preview frame metadata, feature identities and helper availability. Handover actions include `status`, `begin`, `commit` and `abort`. Commit and abort require the project ID and generation from begin. The Host retains private paths, rendered images and XML. Explicitly attached selections enter the conversation through data preview.

#### Token effect

Enabled tool schemas, returned metadata and submitted selections consume tokens. Panning and zooming add none.

#### KV Cache effect

Changing the enabled tools can change the request prefix. Preview frames stay outside the prompt.

## Known Limitations and Deferred Work

- Mode B reads local OGR and GDAL layers. The SHA-256 digest covers the dataset file and layer descriptor. A change elsewhere in a shared file can invalidate the selection. Use self-contained datasets with no pending transaction.
- The lock is advisory. All writers must cooperate. The final digest and file identity checks cannot exclude a process that ignores the lock and writes during rename.
- Studio accepts one root-level QGS file and up to 512 MiB of uncompressed archive data. Only the project archive is committed. Streaming requires relative OGR or GDAL file paths inside the approved workspace. Use self-contained sources or shapefiles with standard lowercase sidecars. Data edits in the private workspace are discarded.
