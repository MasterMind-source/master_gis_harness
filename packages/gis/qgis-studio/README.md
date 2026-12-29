---
description: "Render a trusted QGIS project offscreen, identify features and exchange cartography documents."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-qgis-studio

English | [中文](README.zh.md)

## Summary

QGIS Studio renders a Session’s saved project as PNG and identifies features at displayed pixels. The layout bridge exchanges QML, SLD and QPT documents with cartography plugins. A default canvas render uses the valid saved extent in project coordinates or the full layer extent. Preview edits stay in memory. Desktop edits use a private project copy that the Host can commit or discard.

## Table of Contents

- [Configuration](#configuration)
- [Switch projects and recover edits](#switch-projects-and-recover-edits)
- [Rendering and selection](#rendering-and-selection)
- [Cartography](#cartography)
- [Desktop handover](#desktop-handover)
- [Desktop streaming](#desktop-streaming)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Configuration

The bundle starts disabled. Mount the primary entry for `gis-qgis-studio` and `./layout-bridge` for `gis-qgis-layout-bridge`. Both entries require the native tool registry. The bridge also requires Studio.

To allow tool opens, set Studio’s `trustedRoots` to canonical absolute paths of reviewed workspaces. The list defaults to empty. The Session directory must equal or lie under one of these roots. The `status` and `list_projects` actions report `UNTRUSTED_WORKSPACE` for directories outside these roots or reached through a symbolic link. The defaults for `python` and `timeoutMs` are `/usr/bin/python3` and 15000. Grant only trusted workspaces because tools can open their projects and commit desktop edits.

The Host calls `ctx.gisQgisStudio.open(sessionId, binding)` with an approved absolute `workspaceRoot`, relative `projectPath` ending in `.qgz` or `.qgs`, absolute PyQGIS interpreter `python`, positive per-request `timeoutMs` and nonnegative `initialRevision`. Optional `assets` maps approved IDs to trusted documents with a `format` and XML `document`. Only open reviewed projects, data sources and documents. The private process profile isolates settings and caches but provides no OS sandbox for untrusted projects.

## Switch projects and recover edits

Standalone data analysis needs no QGIS project or desktop checks. Use `list_projects` in `gis.qgis.handover` to discover project paths in the approved workspace. Open a path with `open`. Once a project is active, use `switch` with the target `projectPath` and the current `projectId` and `leaseGeneration`. Studio finishes accepted requests, waits for Qt to exit, and opens the target at a higher generation. Pass the current lease with viewer requests to receive `STALE_LEASE` for a retired project.

Each successful persistent edit replaces the project checkpoint under `.gis-studio-drafts/`. Switching and closing preserve the checkpoint. Studio reopens the saved project after a crash and returns `draftRecovery` from `open`, `switch` and `status`. Use `recover_draft` with the current lease to restore the checkpoint in memory and render a preview. Optionally send the prompt’s `projectDigest`, `revision` and `lease` in `draft` to guard the recovery. A stale draft belongs to different saved bytes and can only be discarded.

Use `save` with the current lease to replace the saved file and clear the draft. Studio compares the saved digest before replacing the file. For `discard_draft`, pass the current lease and `projectRevision`, plus the checkpoint’s `projectDigest`, `revision` and `lease` in `draft`. Studio checks both versions after pending edits finish. A `STALE` or `STALE_LEASE` rejection keeps the edits and checkpoint intact. Host callers have the same operations through `listProjects`, `switchProject`, `projectState`, `recoverDraft`, `discardDraft` and `save`. The Host recovery result includes the PNG.

Invalid input, an invalid expression or missing required project arguments result in `INVALID_ARGS`. A stale project lease keeps its `STALE_LEASE` error. Check the active project and its generation. Runtime failures also keep their original error. Follow the reported guidance to inspect the runtime.

## Rendering and selection

Use the `open` action of `gis.qgis.handover` with a Session-relative `projectPath`. Pass the returned `projectRevision` and a `view` to `render`. Pass the resulting revision and `requestSeq` with a `pixel` to `pick`. The result contains a feature identity or null in `selection`. Open the same `.qgz` in [data preview](../data-preview/README.md) to see the current frame and attach a selection. Use `close` to stop the workers and release the lock.

Call `render({ width, height, extent })` on the returned worker. Each side accepts 1–4096 pixels. Supply west, south, east and north in project coordinates. Display the returned PNG with its actual extent, `projectRevision` and `requestSeq`. A newer render or edit supersedes older frames. Discard a `STALE` result and use the latest frame.

Pass that frame and a top-left pixel `{ x, y, layerId? }` to `pick`. Studio returns the nearest feature within four pixels on the first matching visible vector layer, or null. Send the hit through `qgisClickBack` in [data preview](../data-preview/README.md). The Host checks revision, layer ID, data digest and feature IDs at attachment and submission.

Use `worker.interact(revision, command)` or `gis.qgis.handover` with `action: "interact"`, `projectRevision` and `command`. Results carry the revision for the next command. A successful mutation advances the revision and invalidates the canvas frame. Input refusals preserve the previous edit and frame.

`query_attributes` returns column names and types, and rows whose scalar values follow column order. It applies optional `filterExpression` and `selectedOnly` to the active vector subset, then sorts by `orderBy` with feature ID as a tie-breaker. Pass `offset` and `limit` to page through the result. `totalCount` counts the layer subset, while `filteredCount` counts rows after the query filters. IDs past JavaScript’s safe integer range use decimal strings.

`select_features` shares one selection per vector layer between the table and canvas. Pass `fids`, a project-coordinate `bbox`, or a `point` with a tolerance in project units. A point selects the nearest feature and a box selects intersecting features. Use `replace`, `add`, `toggle`, or `clear`. The result includes selected IDs, their project-coordinate extent when available, and the count. Render at the returned revision to see the highlight. Selection alone leaves the project clean.

## Cartography

Use `ctx.gisQgisLayoutBridge.current(sessionId, workspaceRoot)` to access the same project. `inspect()` returns ordered layer metadata, page dimensions in millimetres and map frames. `exportDocument` reads a layer’s QML or SLD or a layout’s QPT. `importDocument` accepts a trusted document and a target layer ID or new layout name at the inspected revision.

`sync` changes layer visibility or order, applies an approved style, adds a template or updates a named map frame’s layers and extent in its own CRS. A successful edit increments the revision. Inspect again after a refusal or process loss.

Set `registryRoot` to the asset registry’s canonical absolute path to resolve QML and QPT during each edit. Use `assetId` or `asset_id` with a filename stem such as `streets` or a qualified ID such as `survey:styles/streets`. An unpinned reference uses the active snapshot. `version` selects the latest committed snapshot containing that asset version. `snapshotDigest` or `snapshot_id` selects an exact committed snapshot. Inspection reports the applied `style_asset` or `template_asset` with its snapshot and file digests. Set `replace: true` to update a named layout. Use `renderLayout(layoutId, revision)` or the bridge’s `render` edit to render the current first page. Registry templates support static map, text, legend, scale and shape items.

`set_layer_style` edits opacity, applies a named palette or an array of hex colors, and changes classification. Choose `single`, `categorized` or `graduated`. Vector classification uses a field and raster classification uses a band. A single raster band uses continuous coloring. Graduated classification uses equal interval, quantile, Jenks or pretty breaks. Existing asset references record the applied source documents.

`set_layer_filter` applies a vector subset and returns its feature count. Use field names, literal values, comparisons and boolean operators. Pass `null` to clear the subset. An accepted filter removes selected features outside the new subset. `INVALID_EXPRESSION` leaves the previous filter active.

`inspect_layout` returns item IDs, geometry in millimetres and properties specific to each item kind. Send the item ID and a `changes` object to `update_layout_item`. Label text is plain text and font size is in points. Supply a map extent in its own CRS or its scale denominator. A scale bar title sets its unit label. Render the layout at the returned revision to see the edits.

## Desktop handover

Use a writable local filesystem with POSIX `flock`. The Host keeps the descriptor for `<project>.qgz.studio.lock` from open through close, including Qt restarts and replacement of the saved file. A second writer receives `LOCK_CONFLICT`. Keep both the lock and `<project>.qgz.studio.state` after close. Studio atomically replaces the state file to persist the lease generation and publication digests. If the record is unreadable, Studio warns and preserves the draft for review. The kernel releases ownership when the last descriptor closes, including after a Host crash.

Call `beginModeAHandover(sessionId)` on Studio. It drains queued requests and refuses a dirty preview with `DIRTY_PROJECT`. A clean preview moves through `handing_over` to `mode_a`. Only the Host receives `privateCopyPath`. All preview calls, including edits through existing worker references, are suspended during handover and desktop editing.

Bind desktop access to the returned `LeaseKey` fields `sessionId`, `projectId` and `leaseGeneration`. Check all three against `lease(sessionId)` and require `mode_a` for every connection. Subscribe with `onLeaseChange(listener)`, revoke access on departure from `mode_a` or close, and dispose the subscription on teardown. Save desktop changes before commit. Studio stops its managed editor before reading or deleting the copy. Stop any external editor yourself.

`commitModeAHandover(key)` flushes a candidate in the saved project directory, checks the ZIP and XML, then loads it in PyQGIS. It compares the saved SHA-256 to `baseSha256`, replaces the project by rename and syncs the parent directory. `abortModeAHandover(key)` discards the copy and checks the original digest. Both reload Mode B and advance `projectRevision` on success. Commit also returns `newSha256`.

An invalid copy or `CAS_CONFLICT` leaves the saved file untouched. Abort to discard the copy. If the original changed, abort blocks preview access. On `WRITE_UNKNOWN`, stop editing and verify the saved file. Reopening after an interrupted publication requires a digest matching the recorded original or candidate. Studio never replays the write.

## Desktop streaming

Call `await studio.modeA.probe()` before handover. Mode A uses Xpra with HTML5 support, Xvfb and QGIS. Discovery uses absolute PATH entries or absolute paths in `helpers` keyed by `xpra`, `Xvfb` or `qgis`. The probe checks executable files and bounds the Xpra version command to one second. `display: 'xvfb'` means the private display helper is present. A successful probe reports `xpraVersion`. An unavailable result reports `backend: 'xpra'`, `fallbackMode: 'mode-b'` and `reason.code` with guidance. Starting then raises `MODE_A_UNAVAILABLE` with the probe result as its cause.

After `beginModeAHandover`, pass the returned lease to `await studio.modeA.start(lease)`. Studio copies relative local layers under the private workspace, starts QGIS on a dedicated Xvfb display with a fresh profile and waits for Xpra's private Unix socket within `timeoutMs`. The Host upgrades WebSockets over that socket. The desktop uses no TCP listeners. If launch fails with `MODE_A_FAILED`, abort the handover and check the Xpra installation and layer paths before retrying.

Mode A requires Linux and [bubblewrap isolation](../sandbox-runner/README.md). If startup reports `ISOLATION_UNAVAILABLE`, abort the handover and check bubblewrap and user namespace support. Studio never starts the desktop directly on the Host.

The `mode_a_probe` tool action checks helpers before handover. After `begin`, the authenticated owner page calls `gisDataPreview.qgisDesktop` with the Session ID, action, project ID and lease generation, first for `mode_a_start` and then for `mode_a_ticket`. The service dispatches both actions through the tool registry. Only the owner page receives the `ticket` containing the single-use protocol. Minting requires an active Xpra desktop.

On Web profiles Studio registers `/api/gis/qgis-studio/desktop` with the Web server. From an authorized Host operation call `studio.modeA.gateway.mint(lease, invocation.peer)` for the owning Session. Each ticket replaces the previous unused one and expires after `ticketTtlMs` (default 15000, maximum 60000). The upgrade requires the exact listener origin, authenticated owner Peer, Session ID, project ID and live lease generation. Leaving desktop mode, changing generation or closing the project revokes tickets and disconnects streams.

The owner page opens a same-origin WebSocket using `ticket.url` and `ticket.protocols`. Keep the single-use protocol out of logs and frame content. The Host reads Xpra updates and sends complete PNG images in one-way `QGF1` frames. The viewer validates each frame before displaying it. Sending input over this socket closes the connection. Desktop actions require separate approval through `gisComputerUse`.

Emergency Stop and actions with an unknown outcome revoke control, clear pending approvals and block publication for that desktop generation even if the project lock is lost. Studio calls `await studio.modeA.stop(sessionId)` to disconnect viewers, stop the process group and remove the runtime directory after exit. If shutdown is unconfirmed, inspect the isolated processes before recovery.

## Dev Note

One persistent offscreen subprocess runs synchronous painter jobs and feature queries on the Qt main thread. Each worker uses a private home, XDG directories, temporary directory and QGIS profile. A crash invalidates prior frames and triggers one automatic reload of the saved file after successful use. Check `recoveryError` and inspect again if reload fails.

## Model Experience

### Project tools

#### What the model sees

`gis.qgis.inspect` and `gis.qgis.sync` return project, layer and layout metadata for a project open in the Session. `gis.qgis.handover` returns preview frame metadata, feature identities and helper availability. Use these tools for tasks involving an existing `.qgs` or `.qgz`. Inspect standalone data with file or format-specific tools. Handover actions include `status`, `begin`, `commit` and `abort`. Commit and abort require the project ID and generation from begin. The Host retains private paths, rendered images and XML. Explicitly attached selections enter the conversation through data preview.

#### Token effect

Enabled tool schemas, returned metadata and submitted selections consume tokens. Panning and zooming add none.

#### KV Cache effect

Changing the enabled tools can change the request prefix. Preview frames stay outside the prompt.

## Known Limitations and Deferred Work

- Mode B reads local OGR and GDAL layers. The SHA-256 digest covers the dataset file and layer descriptor. A change elsewhere in a shared file can invalidate the selection. Use self-contained datasets with no pending transaction.
- Mode B uses Linux file descriptor paths for project discovery and draft storage. Each checkpoint contains up to 8 MiB of compressed project data and excludes the active feature selection. Plain `.qgs` projects use Mode B, and saving them supports self-contained project files.
- A page contains up to 200 attribute rows and a layer selection holds up to 1,000 features. Categories are limited to 64. Raster categories use exact values from bands of up to 262,144 cells. Continuous and graduated raster styles sample at most 256 cells per axis.
- The lock is advisory. All writers must cooperate. The final digest and file identity checks cannot exclude a process that ignores the lock and writes during rename.
- Studio accepts one root-level QGS file and up to 512 MiB of uncompressed archive data. Only the project archive is committed. Streaming requires relative OGR or GDAL file paths inside the approved workspace. Use self-contained sources or shapefiles with standard lowercase sidecars. Data edits in the private workspace are discarded.
