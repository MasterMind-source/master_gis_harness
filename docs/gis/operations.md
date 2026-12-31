---
description: "Install master_gis, select integrated packs, configure a workspace, and verify spatial conversions and deliverables."
---

# GIS Quick Start and Environment Setup

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

Open a signed release from the Desktop Launcher or use a deployed Web workbench. Select a workspace and describe the result you need. Use capability discovery to choose tools, inspect inputs before writing, and reopen outputs after execution.

**GIS workflows and workbench manuals**

- [Install and launch](#set-up-the-workbench), then [describe a task and inspect inputs](#data-preflight-and-reprojection).
- [Data visualization, interaction and cartography](visualization-studio.md) for map attachments, terrain picking, and QGIS layouts.
- [Creation Mode and extension management](creation-mode.md) for local authoring, signing, and revocation.
- [Workflows, batches and delivery](workflows.md) for DAG approvals, CSV batches, and reproducible delivery.
- [GeoAI modeling and evaluation](geoai.md) for hardware planning, training, and offline evaluation.
- [Domain recipes](domain-recipes.md) for spatial operators and engine requirements.

**Contents**

- [Prerequisites and integrated packs](#choose-and-verify-packs)
- [Platform verification matrix](#platform-maturity)
- [Integrated pack selection](#activate-domain-tools)
- [Install and start the workbench](#set-up-the-workbench)
- [Policy edits and guided pack switching](#policy-and-pack-switch)
- [Natural-language tasks and data intake](#data-preflight-and-reprojection)
- [Approval basics and deliverable checks](#use-the-workbench-and-review-approvals)
- [Find and download public data](#find-and-download-public-data)
- [Troubleshooting and data recovery](#recover-from-common-errors)
- [Operator recovery playbook](#operator-recovery)
- [Publisher signing](#sign-a-release)
- [Runtime boundaries and next steps](#boundaries-and-advanced-tips)
- [Harness reference and upgrade archive](#harness-reference)

<a id="choose-and-verify-packs"></a>

## Prerequisites and integrated packs

The Launcher requires trusted Node.js 24.9+ and Python 3.13+ with SQLite. On Linux, choose Native with Bubblewrap and local GIS libraries, or OCI with a local container engine and the required Linux images. On Windows and macOS, the Launcher blocks startup if the required OCI sandbox is unavailable. [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

Prepare a provider key for the system credential store and a writable instance workspace. In the master_gis desktop launcher, open **Settings → Diagnostics** and select **Check again** under **Environment check**, or use `gis-doctor` with `{"mode":"native"}` or `{"mode":"oci"}` to match the instance. [Host policy and Doctor](../../packages/gis/launcher-core/README.md)

For a source checkout, run the standalone environment check. The Launcher's `gis-doctor` subcommand uses the instance mode above.

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

Use `--json` for machine-readable output, `--config` for inline JSON or a JSON file, and `--env-spec` for an environment specification file. Both Doctor entry points use `schemaVersion: 2` and the same six capability tiers. Each tier reports `ready`, `degraded`, or `blocked`, with affected packs and tools, a reason, and remediation.

| Tier | What to check |
| --- | --- |
| `core_vector_table` | Required Python, GDAL and PROJ worker checks in the selected sandbox. |
| `qgis_cartography` | QGIS processing runtime and required viewer components. |
| `geoai_cpu` | Sandboxed CPU worker for GeoAI. |
| `geoai_gpu` | Supported OCI image and usable GPU passthrough on the selected engine. |
| `oci_sandbox` | Local Linux container daemon, approved CPU image, and GDAL/PROJ smoke test. |
| `dev_authoring` | Ready CPU worker, separate developer pack selection, and launch authorization. |

The standalone check distinguishes host Python (`GIS_HOST_PYTHON`), worker Python 3.14 to <3.15 (`GIS_BACKEND_PYTHON`), and optional GPU Python 3.12 to <3.13 (`GIS_GPU_PYTHON_ROOT`). The GPU check also verifies the installation prefix, target platform and architecture, CPython ABI (`SOABI`), and extension suffix.

With the required checks passing, the core can start when optional QGIS or GPU support is absent. In OCI mode, the probe, worker execution, and cleanup use the same local engine binding. `docker/generate-lock.py` generates an architecture-specific lock from a staged local Docker CPU image and pinned dependencies. `docker/build.py` accepts `--target-arch amd64|arm64` and refuses an ARM64 build when `docker/build-locks/arm64.json` is missing.

On Linux Docker, if the standard CUDA probe fails, Doctor can retry without Container Device Interface (CDI) for a physical NVIDIA GPU with MIG disabled. The helper shipped with the trusted Launcher verifies the GPU UUID in NVIDIA Management Library (NVML), maps the selected GPU and required control devices, and mounts the driver libraries read-only.

In OCI, road graph construction and accessibility use the image's system NetworkX package. Use a stable release in the range `>=3.6.1, <4`. [Road network accessibility](domain-recipes.md#network-and-spatial-statistics)

<a id="platform-maturity"></a>

### Platform verification matrix

Run the environment check on the host and runtime mode you intend to use. Check QGIS and GPU readiness before choosing packs that require those capabilities.

| Platform | Runtime and credential setup |
| --- | --- |
| Windows | Use private NTFS storage, Credential Manager and a local Linux container engine. Check the engine and the approved image before starting. |
| macOS | Use Keychain and a Linux container engine such as Docker Desktop or Podman Machine. Check the selected engine and image from the Launcher. |
| Linux | Use Secret Service for credentials. In Native mode, verify Bubblewrap and any AppArmor user namespace restrictions. In OCI mode, use an approved image matching the target architecture. |

For optional Linux QGIS desktop streaming, check QGIS, Xvfb and Xpra availability. [Mode A setup](visualization-studio.md#stream-the-optional-mode-a-desktop)

Windows users with legacy DPAPI XML credentials must re-enter their key in Windows Credential Manager through the Launcher’s credential setup.

<a id="activate-domain-tools"></a>

### Integrated pack selection

Select signed `.dspack` files by task. The foundation accompanies every GIS deployment. Scenario, flagship, and alias packs reference physical packs. Search `gis_discover_capabilities` with a short English or Chinese task phrase and review the exact tool IDs, pack suggestions, and readiness. [Pack declarations](../../packages/gis/bundle-manifest/packs/)

| Change | Action and timing |
| --- | --- |
| Deferred `lib` tools in the current session | Send the complete desired list to `gis_set_active_tools`. The host replaces the deferred selection atomically for the next step. A validation or authorization failure leaves the previous selection in place. |
| Agent preset | Use the preset picker before the first turn of a new session to choose a preset available in this deployment. Start a new session if the conversation has already begun. |
| Deployment packs | If a required pack is unmounted, preview and confirm the change for the workspace in the Launcher, then restart the GIS instance. [Pack switch procedure](#policy-and-pack-switch) |

An empty list deactivates all deferred tools and lets running calls finish. A request containing only immediately callable tools in `alreadyActive` preserves the deferred selection. After reopening a session, discover the tools again and send the complete deferred selection. [Tool selection](../../packages/preset/gis-context-bridge/README.md)

Discovery distinguishes unobserved status, unmounted packs, policy denials, and confirmed backend unavailability. Refresh an unobserved status or run Doctor. The host controls tool routes, file access, approvals, and developer authorization. Stop on a policy denial until an operator resolves it. For an unavailable host or OCI backend, follow the reported recovery step or choose a verified alternative.

| Kind | Integrated pack | Use or composition |
| --- | --- | --- |
| Physical | `gis-pack-foundation.dspack` | Workspace, preview, metadata, preflight, coordinate conversion, GDAL/OGR, workflows, and delivery. |
| Physical | `gis-pack-vector-data.dspack` | Vector geometry, overlays, joins, topology, spatial SQL, and separately authorized PostGIS. |
| Physical | `gis-pack-cartography-pro.dspack` | Styling, layouts, labels, atlases, and map production. |
| Physical | `gis-pack-terrain-hydro.dspack` | Raster operations, terrain derivatives, visibility, flow, watersheds, and flood screening. |
| Physical | `gis-pack-spatial-analytics.dspack` | Road networks, accessibility, spatial statistics, interpolation, and time-series analysis. |
| Physical | `gis-pack-remote-sensing.dspack` | Change, imagery, spectral, and other reviewed remote-sensing tools with deferred application domains. |
| Physical | `gis-pack-3d-pointcloud.dspack` | PDAL, point-cloud processing, surface and scene tools, 3D tiles, and WebGL2 preview. |
| Physical | `gis-pack-geodesy-survey.dspack` | Geodetic reference, adjustment, traverse checks, GNSS, and RTKLIB. |
| Physical | `gis-pack-ext-engines.dspack` | GRASS GIS, SAGA GIS, WhiteboxTools, and OTB adapters. |
| Physical | `gis-pack-qgis.dspack` | QGIS Studio, layout bridge, Processing, and the QGIS Desktop MCP distribution. |
| Physical | `gis-pack-photogrammetry.dspack` | Camera inspection, COLMAP, and OpenDroneMap reconstruction. |
| Physical | `gis-pack-geoai-dev.dspack` | GeoAI and Creation Mode. Use a separately authorized developer instance with verified private key storage. |
| Scenario | `gis-pack-scenario-accessibility.dspack` | `gis-pack-vector-data` + `gis-pack-spatial-analytics`. |
| Scenario | `gis-pack-scenario-aerial-reconstruction.dspack` | `gis-pack-photogrammetry` + `gis-pack-3d-pointcloud`. |
| Scenario | `gis-pack-scenario-change-detection.dspack` | `gis-pack-remote-sensing` + `gis-pack-terrain-hydro`. |
| Scenario | `gis-pack-scenario-parcel-map.dspack` | `gis-pack-vector-data` + `gis-pack-cartography-pro`. |
| Scenario | `gis-pack-scenario-survey-model.dspack` | `gis-pack-geodesy-survey` + `gis-pack-3d-pointcloud`. |
| Scenario | `gis-pack-scenario-watershed-map.dspack` | `gis-pack-terrain-hydro` + `gis-pack-cartography-pro`. |
| Flagship | `gis-pack-workbench-all.dspack` | All 10 ordinary domain packs above, plus the foundation that accompanies every selection. Excludes developer authoring and free-code execution. |
| Alias | `gis-pack-cartography.dspack` | Compatibility alias for `gis-pack-cartography-pro`. |

The full catalog contains 12 physical packs, 6 scenarios, 1 flagship, and 1 alias. Pack composition automatically includes `gis-pack-foundation`. For the starter parcel map, select the parcel scenario and use the `EPSG:32654` entrance points, flood polygons, and DEM with a PyQGIS/GDAL renderer that supports Chinese glyphs. For New York recovery, stage NYC Open Data parcels and Hudson elevation in NAD83 / UTM zone 18N (`EPSG:26918`). Keep verified originals and backups separate. [Starter map inputs](../../packages/gis/map-production/README.md)

<a id="set-up-the-workbench"></a>

## Install and start the workbench

Verify the platform archive SHA-256 against the publisher’s authenticated digest and extract it into a clean directory with permissions preserved. Use the bundled Node to run `install.mjs install` with `--manifest-sha256` and the publisher’s manifest digest. The offline installer verifies the archive contents and publishes a verified, frozen `releases/<sha256>` copy in your private per-user application data directory. It requires no GIS environment variables. [Release tooling](../../scripts/gis-pack/README.md)

1. Open **master_gis**. If the slim left workspace sidebar shows **Configure API Key**, select it and enter your key in the native OS password dialog. The native host saves it in the system credential store. The WebView shows credential status only and has no plaintext key field.
2. On first use, with the system credential ready and exactly one verified release available, master_gis automatically saves the default policy with the offline `deepseek-flash` rates and a shared $3.00 API budget. If several releases are available or the default rates are missing, choose the release and save the policy in **Settings → Models & Policy**. Leave the budget blank for no cap. For an unlisted model, enter and confirm its rates and context limit. The first check and **Check key and rates** run offline. **Test connection (billable)** sends a billable request.
3. Select a workspace in the sidebar or choose **New**. The topographic map shows the current scenario, with shortcuts under **Quick switch**. You can also choose a pack in the bottom launch bar. Select **Launch master_gis** there to save and verify the selection and open the Web workbench. If you leave a new workspace ID blank, the launcher names it from the selected pack. Keep inputs and outputs in the workspace.

Desktop Launcher scenario cards show the task and capability tags. In **Settings → Packs**, cards also show member packs, dependencies, and authorization requirements. Open **Diagnostics** to see the Doctor summary badge, each capability tier’s readiness, and remediation for degraded or blocked tiers.

The desktop Launcher follows the system's light or dark appearance. In forced-colors mode (`forced-colors`), controls, keyboard focus indicators and status badges use the system palette.

**Settings** opens a drawer with four tabs. Use **Packs** for custom combinations and pack switches, **Diagnostics** for environment checks, **Models & Policy** for release setup, rates, budget and usage, and **Workspaces** for the workspace ID before first launch, runtime mode, container engine and deletion. If the environment check fails, resolve the reported issue and select **Retry environment check**. Required capability failures block launch. Optional gaps such as missing Xpra appear as notices when the required checks pass. [Launcher guide](../../apps/gis-launcher-desktop/README.md#quick-start)

![Configured Web workspace with Flash selected](../assets/showcase/workspace.png)

<a id="policy-and-pack-switch"></a>

### Policy edits and guided pack switching

The desktop policy editor reads `get-policy` and saves through `update-policy`. The update compares `expectedRevision` with the saved revision before writing `probeTimeoutMs`, `startupTimeoutMs`, `concurrency`, or `minBytes`. It preserves all model rates. Reload the saved policy on `POLICY_REVISION_MISMATCH` and review your edits again. The `launcher-restart` badge means you must quit and reopen the Launcher.

Desktop refreshes instance status every five seconds with lightweight `status` polling. Initial load and explicit refresh fetch the current pack options.

On a running instance, choose a scenario or edit its pack selection. In **Settings → Packs**, select **Preview pack switch** (`preview-pack-switch`) to review added and removed packs and tools, Doctor requirements, mutual exclusions, and stale workflow approvals. If you confirm, `switch-packs` starts the switch asynchronously and returns an `operationId` for polling with `operation-status`. The Launcher atomically freezes admission on an idle host, including maintenance work, and refuses the switch if the host is busy.

The Launcher verifies cleanup before starting the target. If startup fails and cleanup is verified, it attempts to restore the prior deployment. Uncertain cleanup, failed rollback, or the need for fresh developer authorization can lead to `manual-recovery-required`. Follow the recovery reason before retrying. After a successful switch or rollback, the desktop reloads the workbench through a native handoff using an HttpOnly cookie.

<a id="ask-the-ai-directly"></a>

<a id="data-preflight-and-reprojection"></a>

<a id="spatial-data-preflight-and-reprojection"></a>

## Start a task in natural language and inspect inputs

1. Keep source files in the active workspace, preferably under `data/`, and write derived files to a separate output directory. Describe the result you need. When you omit filenames or steps, the agent first looks in the accessible workspace and `data/`.
2. If the area, time range, threshold, or deliverable still needs a decision, the agent asks for the missing essentials together in one turn. Supply what you know and confirm the proposed plan.
3. Start with read-only preflight. Check the coordinate reference system (CRS), axis order, horizontal units, vertical datum, geometry validity, and attribute encoding. If the CRS is missing or ambiguous, confirm it with the data provider before proceeding. Keep the originals and confirm the target CRS and calculation units before reprojecting.
4. For dirty data, use `dataset.schema_validate` to check fields and geometry. For spatial GeoJSON or GeoPackage (GPKG) with a UTF-8 CSV, first validate the CSV with the `table` recipe. Confirm join keys, field mappings, and any blank-key repair, then use the `join` recipe of `dataset.attributes.clean` for a one-to-one join. Save cleaned outputs separately and check duplicate keys, unmatched records, feature counts, and attributes.
5. For a UTF-8 CSV with confirmed `EPSG:4326` longitude and latitude columns or a WKT column, check the `composite` recipe of `gis_io_convert.batch`. An attribute-only table needs a spatial layer to produce geometries. After approving writes, reopen the outputs and check CRS, geometry, counts, and encoding. [Approval basics](#use-the-workbench-and-review-approvals)

> Inspect the station layer and registry in this workspace and propose a one-to-one join. Keep the originals. Flag any key, encoding, or CRS decisions before saving the result as a separate GeoPackage.

For GDAL/OGR path, format, layer or parameter errors, see [GDAL/OGR recipes](domain-recipes.md#gdal-ogr-error-guidance).

<a id="review-map-inputs"></a>

For selection attachments and inline PNG review, see [2D map selections and visual review](visualization-studio.md#map-selection-and-visual-review).

<a id="use-the-workbench-and-review-approvals"></a>

## Approval basics and deliverable checks

The workbench manages long sessions through a model-visible history projection, context compaction, and GIS state verification for each request.

**Historical payloads.** `projectModelMessages` keeps raw audit events intact. With `historicalCodePolicy.enabled=true` by default, qualifying payloads from completed turns are replaced in the model’s history by a `HistoricalPayloadHandle`. The UTF-8 byte thresholds are `assistantCodeBytes=2048` for `assistant-code`, `sourceBytes=1024` for `extension-source` and `geoai-script`, `workflowBytes=4096` for `workflow-arguments`, and `toolOutputBytes=4096` for `tool-output`.

Handles carry `requiresReadBack=true` and `executionAuthorized=false`. Use `readBackHistoricalPayload` to recheck authorizations and recover the content. Readback reports `revoked`, `invalidated`, `unreadable`, or `digest-mismatch` for invalid handles. When `evictionFingerprint` changes, `token-meter` invalidates the cached usage anchor and re-estimates the input token count.

**Context compaction.** GIS presets enable `compaction-basic` and `command-compact` and leave `compaction-tool-result-pruner` disabled. Defaults are `auto=true`, `thresholdRatio=0.8`, `retainRatio=0.16`, `headroomTokens=65536`, `compactionRetries=1`, and `maxOverflowRetries=1`. Run `/compact` for manual compaction. The compactor applies deterministic redaction to detached copies for multiline PEM blocks, secrets split across blocks, authentication headers, nested JSON, tool arguments, and private paths. Raw audit logs remain intact.

**Per-request GIS state.** The workbench re-verifies `gis-state` on every `agent/request-projection`. It records the initial snapshot and subsequent changes with `source.kind=request-state` and `form=snapshot`, deduplicating unchanged snapshots. The section identifies the workspace by a SHA-256 hash of its root path and reports `profile`, `packs`, `packRevision`, `bundleVersion`, and `activatedTools`. When available, it includes `selectionVersion` and `workflow` information, including digests and artifact or receipt references for the active run or the latest completed run. The workbench truncates state to fit the configured budgets. Defaults are `maxBytes=4096`, `maxItems=8`, `maxReferences=24`, and `snapshotBytes=32768`.

### Approval card review

1. Verify the four digests (workflow graph and dependencies, inputs and parameters, pinned assets, and resource budget) plus the run revision and execution lease generation. The same SQLite transaction binds the approval to the active deployment’s pack revision, bundle version, and release digest.
2. Select **Allow** to proceed or **Reject** to halt. Request a fresh card after rejection and review the new digests before allowing. Reapprove if a bound value changes.
3. Inspect the result card for status, paths, CRS, skipped checks, and errors. In Simplified Chinese, expand **原始参数与输出** to see the raw payloads.

See [DAG approvals](workflows.md#use-the-workbench-and-confirm-the-run), [batch approvals](workflows.md#run-a-table-driven-batch), and [extension signing approvals](creation-mode.md#approve-and-activate-extensions).

If the effective policy is `approvalPolicy=never`, the service refuses before showing a card. Stop retrying and wait for the user to switch to `workspace-write / ask`, then request one-time approval. This applies to dataset downloads, workflow approvals and extension workbench changes.

<a id="execute-and-deliver"></a>

### Deliverable checks

1. Reopen GeoPackages independently to verify feature counts, CRS, geometry validity, and key attributes.
2. Check rendered maps at target display or print scale for title, legend, font coverage, and clipping.
3. For delivery ZIPs, match file digests against the included `manifest.json`. [Delivery formats](../../packages/gis/delivery-export/README.md)

**Expected result.** Deliverables open in third-party GIS readers and match the manifest digests.

<a id="manage-extensions-and-assets"></a>

<a id="approve-and-activate-extensions"></a>

<a id="pin-hot-plug-assets"></a>

For developer operations, see [extension signing and activation](creation-mode.md#approve-and-activate-extensions) and [data asset pinning](creation-mode.md#pin-hot-plug-assets).

<a id="find-and-download-public-data"></a>

## Find and download public data

1. Ask the workbench to find a public source with `web_search`. An operator must confirm the search model, request limit, and price in the [launcher policy](../../packages/gis/launcher-core/README.md#host-policy) before the tool is available. Search uses the host proxy and shares the API budget with chat.
2. Use `web_fetch` to inspect public HTTPS pages. To save a dataset, use `gis_public_dataset_download` with a new path under `downloads/public/`. Limits are 8 MiB per file, 64 MiB per workspace including sidecars and temporary files, and two concurrent transfers per workspace. [Download tool](../../packages/preset/gis-workbench-policy/README.md#public-dataset-download)
3. Check the download result and its JSON sidecar for the source and final URLs, SHA-256, `untrusted: true`, and the notice on handling downloaded data. The directory is excluded from automatic session context. Treat its contents as data and verify source authority independently. SHA-256 checks byte integrity. To chart a CSV, JSON, or GeoJSON dataset, supply the path and digest as `source.path` and `source.sha256`. [Chart delivery](workflows.md#deliver-a-standalone-chart)

The independent `publicDatasetDownloadPolicy` defaults to `bounded-auto`, which allows eligible downloads without a prompt. To require one-time approval, set `policy.publicDatasetDownloadPolicy` to `ask` in the launcher CLI's `configure` request or `update-policy` patch. In `ask` mode, review the URL, destination, and byte cap before allowing the transfer. If prompts are disabled, the request is denied.

With Clash `fake-ip`, public HTTPS fetches and downloads can use Cloudflare DNS over HTTPS (DoH) when system DNS returns only synthetic addresses for a public hostname. Direct connections to `198.18.0.0/15` remain blocked. Set `DSH_DOH_BOOTSTRAP_IP` to `1.0.0.1` to use Cloudflare's alternate bootstrap address (default `1.1.1.1`). A mixed synthetic DNS answer, unreachable resolver, or failed address validation blocks the request. If you see `FAKE_IP_PROXY_DETECTED`, check proxy DNS and HTTPS access to the resolver before retrying.

<a id="recover-from-common-errors"></a>

## Troubleshooting and data recovery

master_gis shows recovery hints in English or Simplified Chinese according to its UI language. If the OCI daemon is unavailable, start the selected engine in Linux container mode and rerun the check in **Settings → Diagnostics**. If selection is required, choose a verified release in **Models & Policy**. If the signature, digest or path check fails, restore a trusted installation and select it again.

Doctor and hardware advice use the read-only `readResourceBrokerSummary` view. Hardware advice includes `profile.broker`. In a signed desktop installation, the **Resource Broker** panel in **Settings → Diagnostics** shows available, locked and, when reported, total RAM in MiB, plus active, quarantined, stale and orphaned lease counts.

When `availableRamMiB === 0`, Doctor marks `core_vector_table` as blocked and the launcher refuses to start the workbench. For `BROKER_EXHAUSTED`, wait for active work to release capacity and rerun the environment check. For `BROKER_QUARANTINED`, quarantined leases still hold capacity. Copy the inspection command from Diagnostics and follow [offline Broker recovery](#recover-broker-leases). An uninitialized or unreadable ledger leaves available RAM unknown.

A sandbox `RESOURCE_BUSY` refusal means the operation did not start. For the rest of that agent's turn, the workbench blocks further sandbox calls, web fetches, public dataset downloads and workflow creation or runs. Calls already in progress can finish, and read-only diagnostics remain available. The agent reports the refusal and any verified partial results. A new user message clears the turn-level block.

An HTTP 502 from the launcher's ordinary Messages proxy can carry a classified cause. Retry `UPSTREAM_DNS_ERROR`, `UPSTREAM_TIMEOUT`, or `UPSTREAM_HTTP_ERROR` when marked retryable. For `UPSTREAM_TLS_ERROR`, check the certificate or proxy settings. For `CLIENT_ABORTED`, `UPSTREAM_SSE_TRUNCATED`, or `USAGE_MISSING`, review the interrupted request and any recorded usage before resubmitting.

DeepSeek reports a refusal or content filter as `MODEL_REFUSED` and stops the turn without automatic retry. Review the request before resubmitting. For `PAUSE_TURN`, review the partial response before continuing. For `UNKNOWN_STOP_REASON`, check the provider configuration. If context recovery still leaves `CONTEXT_WINDOW_EXCEEDED`, reduce the request size.

GIS sandbox diagnostics use a fixed set of codes, phases, reasons and bounded details. Invalid worker errors appear as `PROCESS_FAILED`. Use the reported reason to correct inputs or inspect the failure before retrying.

For a new cartography output, use a workspace-relative path such as `runs/overview`. On Linux the workbench creates missing parent folders inside the authorized workspace. Symlinks, changed parents and existing outputs are refused. New folders can remain after a failed job.

| Symptom or code | Cause | Recovery |
| --- | --- | --- |
| `LAYOUT_OVERFLOW` | The legend or scale bar exceeds its reserved size. `actualMm` and `availableMm` report the failing dimension in whole millimetres. | Enlarge the reserved area or simplify the item before retrying. |
| `EXPORT_FAILED` with `EXPORT_RESULT` | QGIS returned a named export failure such as `FileError` or `MemoryError`. Unrecognized results appear as `Unknown`. | Inspect the reported result and correct the cause before retrying. |
| GeoTIFF fails to open | Truncated or damaged raster. | Inspect read-only, obtain a verified backup from the data provider, and reopen. |
| Parcels misaligned with basemap | Declared CRS disagrees with stored coordinates, such as degrees declared for metre coordinates near X 580,000 / Y 4,510,000. | Inspect read-only, confirm the true CRS with the provider, and reproject from the verified original. |
| Run remains awaiting approval after an operator rejection | The operator declined the approval card. | Request a fresh card, review the digests, and select **Allow**. |
| Stale approval digest | The input changed. Even one DEM pixel invalidates approval. | Refresh the run and approve the updated digests. Unchanged steps reuse cached outputs. |
| Expired map or table selection | The draft refers to a timed-out selection. | Clear the attachment, reselect the feature, and attach it again. [Selection recovery](visualization-studio.md#recover-from-common-errors) |
| Stale or unknown readiness | Current environment check is missing. | Rerun the check in **Settings → Diagnostics** or run `gis-doctor` and follow the reported remediation. |
| `EXTENSION_REVOKED` or missing store root | The snapshot was revoked under lock or the extension store could not be resolved (`unknown`). | Confirm revocation or restore the trusted store root. Approve a replacement for a revoked snapshot. [Extension recovery](creation-mode.md#recover-from-common-errors) |
| Pack runtime mismatch before signing | The archive runtime files differ from the staged `lib/` copies under `runtime/packages`. | Rebuild the affected runtime and pack archives, then stage into fresh directories. [Publisher signing](#sign-a-release) |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` or POSIX private-file errors | The host could not verify private access to developer storage, signing keys, snapshots, or revocation records. | On Windows, use private NTFS storage with verified ownership and ACLs. On POSIX hosts, remove symbolic links and check the expected owner UID, `0700` key directories, and `0600` private keys. |
| Heavy raster refused admission | Available RAM falls below the threshold or another job holds the exclusive lease. | Check the capacity report and active leases before resubmitting. [Broker recovery](#recover-broker-leases) [Runtime limits](#boundaries-and-advanced-tips) |

### New York terrain and parcel recovery

1. Inspect `terrain.tif` and `parcels.gpkg` read-only to identify truncation and CRS mismatch.
2. Restore `backup.tif` and `original.gpkg` and confirm both are `EPSG:26918`.
3. Reproject the verified parcel original to `EPSG:4326` and inspect the restored raster and reprojected parcels independently in GDAL/OGR.

> Check the CRS of `backup.tif` and `original.gpkg`, then save the parcels in `EPSG:4326` as `runs/parcels_wgs84.gpkg`. Report the raster dimensions and parcel count.

Reopen the backup to check the expected raster dimensions. Verify that projected parcel counts and attributes match the originals.

![Terrain and parcel recovery beside the corrected map](../assets/manual/recovery.png)

<a id="operator-recovery"></a>

## Operator recovery playbook

Run the commands from a trusted source checkout with its workspace dependencies available. Replace each quoted placeholder with a value from your maintenance records. Keep lease and billing output private.

<a id="recover-broker-leases"></a>

### Recover a resource Broker lease

1. On the Linux host, stop every instance and worker sharing the Broker database and prevent automatic restarts throughout recovery. Identify the configured absolute database path. Replace `<BROKER_DB>` in the inspection command provided by Diagnostics or shown below. The command invokes `broker-cli.ts`.

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json
```

Inspection reports available and total CPU threads and RAM in MiB, plus each lease's state, generation, run, owner, heartbeat and confirmation token. Without `--db`, inspection uses `GIS_RESOURCE_BROKER_DB` or the default `~/.local/state/dsh-gis/resource-broker.sqlite`. On POSIX, the reader checks the ownership and identity of the database and WAL, opens a private copy read-only, and rejects a changed snapshot. Keep the Broker database, WAL and SHM together throughout recovery. Copying the database alone can omit committed WAL entries.

2. Match the lease to the run's records. Record the maintenance fence, independent evidence of worker exit and separate evidence of completed scratch cleanup. A dead PID or stale heartbeat is insufficient, especially for older leases without a recorded boot ID and process start time. Use the isolation and any targets in the inspection output and the launch record.

| Condition | Evidence and flags for both transitions |
| --- | --- |
| Worker exit and scratch cleanup | Supply `--maintenance-evidence <MAINTENANCE_REF>`, `--exit-source supervisor\|process-group\|sandbox\|execution-log`, `--exit-evidence <EXIT_REF>`, and `--cleanup-evidence <CLEANUP_REF>`. Choose one exit source and use distinct exit and cleanup references. |
| Isolation or recovery targets need evidence | Supply `--runtime-evidence <RUNTIME_REF>` when the lease lacks recorded isolation or applicable targets, or has neither a recorded container nor cgroup path. When the CLI has no recorded isolation, include `--runtime host\|L1_BWRAP\|L1_OCI` and `--cgroup-mode used\|none`, choosing the values that match the run. |
| OCI runtime | Supply `--oci-engine podman\|docker` and `--container <CONTAINER>` with the full ID or exact name. For Docker add `--oci-socket <OCI_SOCKET>` for the run's local Unix socket. The CLI checks that the target container is absent on that engine. |
| Run used a cgroup | Supply `--cgroup-path <CGROUP_PATH>` for the exact cgroup v2 subtree. The CLI checks that it is empty or absent. The OCI and cgroup checks apply only when the run used each mechanism. |
| `OUTCOME_UNKNOWN` or `PUBLICATION_UNKNOWN` | Review the destination, publication records and scratch cleanup for the same run. In addition to exit and cleanup evidence, supply `--publication published\|not-published\|not-applicable` and `--publish-evidence <PUBLISH_REF>` for the verified disposition. Keep the lease quarantined if you cannot confirm it. |
| GPU lease | The Broker samples live telemetry for the recorded GPU UUID. Settlement requires no compute PIDs and VRAM within the allowed tolerance of the recorded baseline. Missing telemetry or failed verification keeps capacity reserved. |

3. Quarantine a `running` lease first. The same step applies to a `reserved` lease. The example uses a supervisor record. Append the applicable runtime and target flags from step 2 before executing it.

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker quarantine \
  --db "<BROKER_DB>" --lease "<LEASE_ID>" --confirm "<CONFIRM_TOKEN>" \
  --maintenance-evidence "<MAINTENANCE_REF>" --exit-source supervisor \
  --exit-evidence "<EXIT_REF>" --cleanup-evidence "<CLEANUP_REF>"
```

4. Inspect again after quarantine and use the fresh token for `settle`. For a lease already in `quarantined`, start with inspection and proceed directly to settlement once all evidence is verified. Use the same targets shown by inspection, including any targets first recorded at quarantine. Append the applicable flags from step 2, including the publication disposition and reference for uncertain outcomes.

```sh
pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker settle \
  --db "<BROKER_DB>" --lease "<LEASE_ID>" --confirm "<CONFIRM_TOKEN>" \
  --maintenance-evidence "<MAINTENANCE_REF>" --exit-source supervisor \
  --exit-evidence "<EXIT_REF>" --cleanup-evidence "<CLEANUP_REF>"
```

Under a SQLite write lock, the Broker rechecks the database and WAL identities and the lease ID, generation, state, run, heartbeat and any recorded owner start identity. It commits a single matching transition with the prior state and recovery evidence. Quarantined leases retain capacity until verified settlement. Desktop diagnostics and `inspect` are read-only. Inspect again after settlement, a refusal or an uncertain result. Resume instances only after verifying the committed state and resolving any separate publication lockout.

<a id="reconcile-search-usage"></a>

### Reconcile search usage

The Launcher reserves the worst-case token and search cost before forwarding a search, and a request with unresolved charges keeps its full reservation. Use the following states to decide whether chat can continue.

| Metering state | New ordinary chat | New `web_search` |
| --- | --- | --- |
| Verified cap-bounded charge (`bounded`) | Allowed within the remaining budget. | Blocked until exact settlement. |
| Unverified charge or ledger failure | Blocked. This includes legacy `unknown`, interrupted requests with no live owner, unauthorized or excessive use, tariff mismatch, unclassifiable errors, and a corrupt ledger. | Blocked. |
| Legitimate request still in flight | Normal budget and concurrency checks. The active request is tracked in memory and loses that exemption on restart. | Normal budget and concurrency checks. |

1. Quit the Launcher and its instances and prevent restart until recovery is complete. Use the absolute path to the private Launcher data root containing `host/usage.sqlite`. Inspect the pending request by its full ID. The command reads the original quote and returns a confirmation token without starting the Launcher, its proxy, or IPC.

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search inspect \
  --request-id "<REQUEST_ID>" --json
```

2. The Launcher keeps the full request ID locally and sends no copy to the provider. Use independent billing evidence to match exactly one provider charge to the local request. Check the request time window, model, token counts, original unit price and the account's billing export. Keep the row blocked if you cannot establish a unique match. For either write, `--launcher-stopped` and `--billing-verified` attest to those operator checks. Supply `--billing-evidence <BILLING_REF>` as a record ID of up to 128 ASCII letters, digits, underscores or hyphens, starting with a letter or digit. The command rejects IDs starting with `sk-` and does not accept URLs. Keep credentials out of the reference. The audit stores its digest.

3. Use exact billed prompt and completion token counts, search count, search charge and total charge to settle. Pass decimal integers. Token counts may be zero. Search count, unit price and both charges must be positive. Use nanoUSD for prices and amounts. The ledger checks the original quote, token and search limits, and the charge arithmetic before atomically settling the reservation and recording the audit entry. Legacy `unknown` requires this exact evidence. Do not write off the fee, invent a search count or substitute the reserved maximum for the bill. These actions would post an unverified charge.

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search reconcile \
  --request-id "<REQUEST_ID>" --confirm "<CONFIRM_TOKEN>" \
  --launcher-stopped --billing-verified --billing-evidence "<BILLING_REF>" \
  --bill-model "<MODEL>" --bill-unit-price-nano-usd "<UNIT_PRICE>" \
  --prompt-tokens "<PROMPT_TOKENS>" --completion-tokens "<COMPLETION_TOKENS>" \
  --search-requests "<SEARCH_COUNT>" --search-cost-nano-usd "<SEARCH_COST>" --total-nano-usd "<TOTAL_COST>"
```

4. If the exact bill is pending, use `bound` only for an eligible `unknown` row with an audited missing search count. The provider evidence must affirm positive ceilings for search count and total cost within the original quote. The total ceiling must cover the maximum search count at the original unit price. An HTTP success status, missing count or reserved quote alone provides no billing proof. A successful bound retains the full reservation and blocks search while allowing ordinary chat within the remaining budget.

```sh
pnpm --filter @deepseek-ai/dsh-gis-launcher-core run launcher "<LAUNCHER_ROOT>" search bound \
  --request-id "<REQUEST_ID>" --confirm "<CONFIRM_TOKEN>" \
  --launcher-stopped --billing-verified --billing-evidence "<BILLING_REF>" \
  --bill-model "<MODEL>" --bill-unit-price-nano-usd "<UNIT_PRICE>" \
  --max-search-requests "<MAX_SEARCH_COUNT>" --max-total-nano-usd "<MAX_TOTAL_COST>"
```

Both writes use an exclusive ledger connection and compare the pending state and original quote inside the transaction. If a command reports a lock, quote mismatch or uncertain result, keep the Launcher stopped and inspect again before retrying. Inspect again for a fresh token when exact evidence becomes available after a successful `bound`.

<a id="sign-a-release"></a>

## Stage and sign a publisher release

Build the checkout and pack archives for the target platform and architecture with the same Node version and ABI used by the signer. Run `scripts/gis-pack/stage.mjs` with the checkout, balanced packs and a fresh output directory plus `--materialized`. It copies the balanced archives and produces a runtime with zero symlinks and a SHA-256 inventory in `gis-runtime-closure.json` (`gis-runtime-closure.v1`). Package manifests stay byte-for-byte intact.

Use the independently distributed `sign.mjs` from `release-build` to run `stage --materialized --build-python` on that output and `sign --build-python` in the `release` trust domain. The signer checks the inventoried files and target binaries, compares archived runtime files with staged bytes without executing target code, and verifies that every required `release-spki.txt` matches the trusted publisher SPKI, including copies for hoisted sandbox runners. Use the same trusted tool to `verify` and `install` the signed release. [Release commands](../../scripts/gis-pack/README.md)

<a id="boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

- **Host networking and offline compute.** All five GIS presets run search, fetch, and approved downloads on the host. Compute sandboxes stay offline with `--unshare-all` in `L1_BWRAP` and `--network=none` in `L1_OCI`. The presets disable `tool-bash`, `tool-pwsh`, and `ptc-runtime`. Stock `web-app` keeps its existing Web configuration.
- **Model-visible skills.** The union of model-visible skills in the launcher’s pack-scoped profiles contains 13 skills. Across all profiles, that union contains 26, with at most 10 in any single profile. `skill-gis-environment-diagnosis` is operator-only.
- **Memory tiers.** Standard tiers are 1, 2, and 4 GiB. The explicitly selected 6 GiB tier requires the `sci` image in OCI, reserves an exclusive lease, and requires 1 GiB of additional free host RAM.
- **Developer pack exclusivity.** `gis-pack-geoai-dev.dspack` and `gis-pack-workbench-all.dspack` are mutually exclusive even with developer authorization. [Developer storage and authorization](creation-mode.md#isolated-dev-keys)
- **Remote sensing and cloud connectors.** Deferred remote-sensing domains are outside the reviewed tool set. The two cloud connectors appear separately from the local integrated packs. Google Earth Engine is disabled. OGC requires separate authorization and service setup. Use synchronous Processes over loopback HTTPS.

Continue with [visualization and cartography](visualization-studio.md), [Creation Mode](creation-mode.md), [workflows and delivery](workflows.md), [GeoAI](geoai.md), or [domain recipes](domain-recipes.md).

<a id="harness-reference"></a>

## Harness reference and upgrade archive

- [Web UI, model configuration, and integrations](../user/guide/index.md)
- [Harness architecture](../architecture.md) · [Plugin development](../user/develop/basic/index.md)
- [Upgrade archive by release](../upgrade-guide/)
