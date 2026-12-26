---
description: "Install the signed GIS release, select integrated packs, configure the workbench, and verify spatial conversions and deliverables."
---

# GIS Quick Start and Environment Setup

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

Install the signed GIS release, configure an isolated workspace, inspect source data before writing, and verify approvals and results. Use the reading map to continue with a specific task.

**Reading map**

- [Quick start and environment setup](#choose-and-verify-packs) for installation, pack selection, and recovery.
- [Data visualization, interaction and cartography](visualization-studio.md) for map attachments, terrain picking, and QGIS layouts.
- [Creation Mode and extension management](creation-mode.md) for local authoring, signing, and revocation.
- [Workflows, batches and delivery](workflows.md) for DAG approvals, CSV batches, and reproducible delivery.
- [GeoAI modeling and evaluation](geoai.md) for hardware planning, training, and offline evaluation.
- [Domain recipes](domain-recipes.md) for spatial operators and engine requirements.

**Contents**

- [Prerequisites and integrated packs](#choose-and-verify-packs)
- [Platform verification matrix](#platform-maturity)
- [Integrated pack selection](#activate-domain-tools)
- [Installation and four-step setup](#set-up-the-workbench)
- [Policy edits and guided pack switching](#policy-and-pack-switch)
- [Spatial data preflight and reprojection](#data-preflight-and-reprojection)
- [Approval basics and deliverable checks](#use-the-workbench-and-review-approvals)
- [Troubleshooting and data recovery](#recover-from-common-errors)
- [Runtime boundaries and next steps](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## Prerequisites and integrated packs

The Launcher requires trusted Node.js 24.9+ and Python 3.13+ with SQLite. On Linux, choose Native with Bubblewrap and local GIS libraries, or OCI with a local container engine and the required Linux images. On Windows and macOS, the Launcher blocks startup if the required OCI sandbox is unavailable. [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

Prepare a provider key for the system credential store and a writable instance workspace. Run the Launcher’s **Environment check** or use `gis-doctor` with `{"mode":"native"}` or `{"mode":"oci"}` to match the instance. [Host policy and Doctor](../../packages/gis/launcher-core/README.md)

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

<a id="platform-maturity"></a>

### Platform verification matrix

Use the [verification evidence manifest](../../scripts/gis-doctor/evidence-schema.mjs) to record the tier, OS, architecture, engine, commit, check results, missing evidence, and artifact digest. The manifest is separate from the six-tier Doctor v2 readiness report and its 64 KiB output limit.

| Evidence tier | What it covers |
| --- | --- |
| `Cloud OS Runner` | Checks exercised on the hosted OS and architecture. |
| `Virtualized` | End-to-end behavior in a named VM or virtualized container engine, including its local Linux daemon, image, and container lifecycle. |
| `Physical Hardware` | End-to-end behavior on the target device, including GPU acceleration, display, and signed release acceptance where applicable. |

The GIS platform workflow (`.github/workflows/gis-platform.yml`) covers these `Cloud OS Runner` checks. Read each result at the tier and configuration recorded in its evidence.

| Runner | Checks |
| --- | --- |
| `windows-latest` | Native NTFS ACLs verified through pinned handles, Credential Manager, digest-pinned Python, SQLite WAL, and Rust IPC. OCI remains `LIMITED` here. Run the separate OCI check with a local Linux Docker daemon on a Windows named pipe and the approved `gis-oci-cpu:v7` image. |
| `macos-latest` (`darwin/arm64`) | Native Node, TypeScript, Python, and Rust with an isolated temporary Keychain. OCI via Docker Desktop or Podman Machine remains `LIMITED` without separate engine verification. |
| `ubuntu-24.04-arm` | Native ARM64 Node, TypeScript, Python, and Rust, plus build and lock rejection checks. ARM64 OCI and GPU builds remain `LIMITED` until the official ARM64 CPU base image is built and signed. |
| `ubuntu-24.04` (x64) | AppArmor user namespaces, temporary Secret Service, installation and launch with a dev-test signature, rejection of that signature by the release launcher, and isolated QGIS Mode A with the `QGF1` relay. |

The Linux x64 Mode A check starts the isolated QGIS/Xvfb/Xpra stack, verifies owner login, decodes the first PNG and subsequent frames, and checks expiry, replay, second-tab denial, revocation, and teardown. Missing helper prerequisites yield `LIMITED`, while a failed check fails the CI step. [Mode A setup](visualization-studio.md#stream-the-optional-mode-a-desktop)

Physical GPU acceleration, display and WebView behavior, live Xpra first-frame delivery on the target device, and production release signing remain `LIMITED`. Verify production-signed artifacts on the target hardware for release sign-off.

Windows users with legacy DPAPI XML credentials must re-enter their key in Windows Credential Manager through the Launcher’s credential setup.

<a id="activate-domain-tools"></a>

### Integrated pack selection

Select signed `.dspack` files by task. GIS tools start unloaded and are discovered and mounted on demand from the authorized composition. The foundation accompanies every GIS selection. Scenario, flagship, and alias packs reference physical packs. Selection grants eligibility for discovery. The host separately grants file access and configures the required engines. [Pack declarations](../../packages/gis/bundle-manifest/packs/)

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

## Installation and four-step setup

Verify the platform archive SHA-256 against the publisher’s authenticated digest and extract it into a clean directory with permissions preserved. Use the bundled Node to run `install.mjs install` with `--manifest-sha256` and the publisher’s manifest digest. The offline installer verifies the archive contents and publishes a verified, frozen `releases/<sha256>` copy in your private per-user application data directory. It requires no GIS environment variables. [Release tooling](../../scripts/gis-pack/README.md)

**Archive contents.** `scripts/gis-pack/distribute.mjs` assembles the prebuilt native Launcher, pinned Node and Python runtimes, trusted Launcher files, and the signed release. The release uses a materialized, zero-symlink runtime closure (`gis-runtime-closure.v1`). Tauri bundling is disabled (`bundle.active = false`). On macOS the assembler lays out the `.app`.

**Bundled Python.** Tauri’s `verify_bundled_python` checks the separate `python-runtime.json` manifest (`gis-python-runtime.v1`) against a build-time digest. The check verifies the target, bundled interpreter, and file inventory before the Launcher passes the interpreter to its private host process. [Launcher configuration](../../apps/gis-launcher-desktop/README.md#host-setup)

**Signed release selection.** Open the Launcher and select an installed, verified candidate. Desktop setup uses an opaque `candidateId`. The Launcher resolves the path privately, pins the directory and digest, and checks them again on verification and startup.

If the Launcher reports `RELEASE_SELECTION_REQUIRED`, select a verified candidate. For `RELEASE_DIGEST_MISMATCH`, check the selected directory against the intended digest. For `UNSAFE_RELEASE`, `CHECK_RELEASE_PATHS`, or `SIGNATURE_INVALID`, check the trusted installation and restore a verified release before retrying.

**Offline pricing.** Desktop onboarding prefills rates from `list.usage.offlinePricing` (`schemaVersion: 1`, `version: 1`, `currency: "USD"`). Rates are in billionths of a US dollar per token. You can override the context size and both rates with positive integers. Unknown models require explicit tariff confirmation (`CONFIRM_MODEL_TARIFF`). A missing tariff returns `CONFIGURE_TARIFF`.

| Model | Context (tokens) | Input rate | Output rate |
| --- | --- | --- | --- |
| `deepseek-flash` | 1,048,576 | 140 | 280 |
| `deepseek-v4-pro` | 1,048,576 | 1,740 | 3,480 |

1. **Policy and budget (策略与预算).** Select a verified release candidate, choose the model, review the prefilled rates, and set an optional shared spending cap.
2. **Model credential (模型凭据).** Enter the key in the native prompt. The Launcher sends it over private stdin to initialize the system credential store. Run the offline check. The separate connection probe sends a billable request.
3. **Workspace (工作区).** Enter the instance ID, select Native or OCI, and choose the container engine for OCI. Keep inputs and outputs inside the resulting workspace.
4. **Scenario preset (场景预设).** Choose one scenario and click **Create workspace (创建工作区)**. If the release has no scenarios, open the instance editor from the wizard. Use the editor to adjust packs and resolve required failures in **Environment check (环境体检)**. Click **Save and verify signature (保存并验签)**, then **Start workbench (启动工作台)**. [Host policy](../../packages/gis/launcher-core/README.md#host-policy)

**Expected result.** The Web workbench opens on the instance workspace with Flash selected.

![Configured Web workspace with Flash selected](../assets/showcase/workspace.png)

<a id="policy-and-pack-switch"></a>

### Policy edits and guided pack switching

The desktop policy editor reads `get-policy` and saves through `update-policy`. The update compares `expectedRevision` with the saved revision before writing `probeTimeoutMs`, `startupTimeoutMs`, `concurrency`, or `minBytes`. It preserves all model rates. Reload the saved policy on `POLICY_REVISION_MISMATCH` and review your edits again. The `launcher-restart` badge means you must quit and reopen the Launcher.

Desktop refreshes instance status every five seconds with lightweight `status` polling. Initial load and explicit refresh fetch the current pack options.

On a running instance, choose a scenario or edit its pack selection. Review `preview-pack-switch` for added and removed packs and tools, Doctor requirements, mutual exclusions, and stale workflow approvals. If you confirm, `switch-packs` starts the switch asynchronously and returns an `operationId` for polling with `operation-status`. The Launcher atomically freezes admission on an idle host, including maintenance work, and refuses the switch if the host is busy.

The Launcher verifies cleanup before starting the target. If startup fails and cleanup is verified, it attempts to restore the prior deployment. Uncertain cleanup, failed rollback, or the need for fresh developer authorization can lead to `manual-recovery-required`. Follow the recovery reason before retrying. After a successful switch or rollback, the desktop reloads the workbench through a native handoff using an HttpOnly cookie.

<a id="ask-the-ai-directly"></a>

<a id="data-preflight-and-reprojection"></a>

## Spatial data preflight and reprojection

1. Place source layers in the workspace and keep source files separate from output folders.
2. Run read-only CRS and geometry preflight first. Confirm ambiguous CRS declarations with the data provider before writing.
3. Send the conversion request and review any approval card before execution. [Approval basics](#use-the-workbench-and-review-approvals)
4. Reopen outputs in an independent reader to confirm CRS, feature counts, geometry validity, and UTF-8 attributes. Close GeoPackages after edits and use a projected metre CRS for buffers and areas.

> Check the CRS of the entrances, flood polygons, and DEM. Save separate `EPSG:4326` copies of the two vector layers and report their paths.

**Expected result.** Both `EPSG:4326` outputs open independently with 3 valid entrance points, 1 valid flood polygon, and preserved Chinese attributes.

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

**Expected result.** Rejected runs write no output. Freshly approved runs produce reopenable outputs within the reviewed scope.

See [DAG approvals](workflows.md#use-the-workbench-and-confirm-the-run), [batch approvals](workflows.md#run-a-table-driven-batch), and [extension signing approvals](creation-mode.md#approve-and-activate-extensions).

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

<a id="recover-from-common-errors"></a>

## Troubleshooting and data recovery

The desktop Launcher shows recovery hints in English or Simplified Chinese according to its UI language. If the OCI daemon is unavailable, start the selected engine in Linux container mode and rerun **Environment check**. For a release digest mismatch, reinstall a trusted release and select it again.

| Symptom or code | Cause | Recovery |
| --- | --- | --- |
| GeoTIFF fails to open | Truncated or damaged raster. | Inspect read-only, obtain a verified backup from the data provider, and reopen. |
| Parcels misaligned with basemap | Declared CRS disagrees with stored coordinates, such as degrees declared for metre coordinates near X 580,000 / Y 4,510,000. | Inspect read-only, confirm the true CRS with the provider, and reproject from the verified original. |
| Run remains awaiting approval | Previous confirmation was rejected. | Request a fresh card, review the digests, and select **Allow**. |
| Stale approval digest | The input changed. Even one DEM pixel invalidates approval. | Refresh the run and approve the updated digests. Unchanged steps reuse cached outputs. |
| Expired map or table selection | The draft refers to a timed-out selection. | Clear the attachment, reselect the feature, and attach it again. [Selection recovery](visualization-studio.md#recover-from-common-errors) |
| Stale or unknown readiness | Current environment check is missing. | Rerun **Environment check** or `gis-doctor` and follow the reported remediation. |
| `EXTENSION_REVOKED` or missing store root | The snapshot was revoked under lock or the extension store could not be resolved (`unknown`). | Confirm revocation or restore the trusted store root. Approve a replacement for a revoked snapshot. [Extension recovery](creation-mode.md#recover-from-common-errors) |
| Pack runtime mismatch before signing | The archive runtime files differ from the staged `lib/` copies under `runtime/packages`. | Append `--check-runtime` to the release signing tool’s `sign` or `test-sign` command. It compares bytes without executing unsigned code. A clean host rebuild clears stale JavaScript chunks. Rebuild and restage the reported files before signing. |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` or POSIX private-file errors | The host could not verify private access to developer storage, signing keys, snapshots, or revocation records. | On Windows, use private NTFS storage with verified ownership and ACLs. On POSIX hosts, remove symbolic links and check the expected owner UID, `0700` key directories, and `0600` private keys. |
| Heavy raster refused admission | Available RAM falls below the threshold or another job holds the exclusive lease. | Check available RAM and wait for the active lease to clear. [Runtime limits](#boundaries-and-advanced-tips) |

### New York terrain and parcel recovery

1. Inspect `terrain.tif` and `parcels.gpkg` read-only to identify truncation and CRS mismatch.
2. Restore `backup.tif` and `original.gpkg` and confirm both are `EPSG:26918`.
3. Reproject the verified parcel original to `EPSG:4326` and inspect the restored raster and reprojected parcels independently in GDAL/OGR.

> Check the CRS of `backup.tif` and `original.gpkg`, then save the parcels in `EPSG:4326` as `runs/parcels_wgs84.gpkg`. Report the raster dimensions and parcel count.

**Expected result.** `backup.tif` reads 241 × 244. `runs/parcels_wgs84.gpkg` contains 799 reprojected parcels with all attributes intact.

![Terrain and parcel recovery beside the corrected map](../assets/manual/recovery.png)

<a id="boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

- **Model-visible skills.** The union of model-visible skills in the launcher’s pack-scoped profiles contains 13 skills. Across all profiles, that union contains 26, with at most 10 in any single profile. `skill-gis-environment-diagnosis` is operator-only.
- **Memory tiers.** Standard tiers are 1, 2, and 4 GiB. The explicitly selected 6 GiB tier requires the `sci` image in OCI, reserves an exclusive lease, and requires 1 GiB of additional free host RAM.
- **Developer pack exclusivity.** `gis-pack-geoai-dev.dspack` and `gis-pack-workbench-all.dspack` are mutually exclusive even with developer authorization. [Developer storage and authorization](creation-mode.md#isolated-dev-keys)
- **Remote sensing and cloud connectors.** Fifteen deferred remote-sensing domains lack live readback evidence. The two cloud connectors appear separately from the local integrated packs. Google Earth Engine is a disabled candidate. OGC requires separate authorization and service setup. Its verified scope is synchronous Processes over loopback HTTPS. WPS remains unverified.

Continue with [visualization and cartography](visualization-studio.md), [Creation Mode](creation-mode.md), [workflows and delivery](workflows.md), [GeoAI](geoai.md), or [domain recipes](domain-recipes.md).
