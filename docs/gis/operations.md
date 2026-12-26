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
- [Integrated pack selection](#activate-domain-tools)
- [Installation and four-step setup](#set-up-the-workbench)
- [Spatial data preflight and reprojection](#data-preflight-and-reprojection)
- [Approval basics and deliverable checks](#use-the-workbench-and-review-approvals)
- [Troubleshooting and data recovery](#recover-from-common-errors)
- [Runtime boundaries and next steps](#boundaries-and-advanced-tips)

<a id="choose-and-verify-packs"></a>

## Prerequisites and integrated packs

The Launcher requires trusted Node.js 24.9+ and Python 3.13+ with SQLite. On Linux, choose Native with Bubblewrap and local GIS libraries or OCI with a container engine and the required Linux images. Use OCI on Windows and macOS for standard instances. Native Windows cannot satisfy the developer instance’s POSIX private-key checks. Launch that instance on a host that verifies POSIX ownership and permissions. [Launcher host setup](../../apps/gis-launcher-desktop/README.md#host-setup)

Obtain the trusted GIS Launcher separately from the signed release. Verification checks the pinned publisher, manifest signature, runtime files, and pack digests. Have a provider credential for the system credential store and a writable instance workspace. You can set a shared spending cap in the setup wizard. Run the Launcher's **Environment check** or use `gis-doctor` with `{"mode":"native"}` or `{"mode":"oci"}` to match the instance. Resolve required failures before starting, and check optional findings for the features you plan to use. [Release installation](../../scripts/gis-pack/README.md) · [Host policy and doctor](../../packages/gis/launcher-core/README.md)

For a source checkout, run the standalone environment check. The Launcher's `gis-doctor` subcommand uses the instance mode above.

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

Use `--json` for machine-readable output, `--config` for inline JSON or a JSON file, and `--env-spec` to supply an environment specification file. The report checks three Python roles.

| Role | Configuration | Required checks |
| --- | --- | --- |
| Required `hostPython` | `hostPythonPath` / `GIS_HOST_PYTHON` | Checks the host interpreter. |
| Required `workerPython` | `pythonPath` / `GIS_BACKEND_PYTHON` | Requires Python 3.14 to <3.15. |
| Optional `gpuPython` | `gpuPythonRoot` / `GIS_GPU_PYTHON_ROOT` | Requires Python 3.12 to <3.13. Checks the installation prefix, machine architecture, platform, CPython ABI (`SOABI`), and `extensionSuffix`. |

A failed required check blocks readiness. A failed optional GPU check degrades the report.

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
| Physical | `gis-pack-geoai-dev.dspack` | GeoAI and Creation Mode. Opt in on a host that verifies POSIX key ownership and permissions, using a separately authorized developer instance. |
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

Install the signed release through the separately obtained trusted Launcher and complete the four-step wizard. Check the Launcher deployment before opening the wizard.

**Trusted build and Node.** The desktop build uses compile-time `GIS_LAUNCHER_BUILD_DIR` first, then the `GIS_LAUNCHER_TRUSTED_DIR` environment variable. With neither set, it looks for `trusted` under its resources, beside the executable, and in system data. The build must match `GIS_LAUNCHER_BUILD_SHA256` or startup reports `CHECK_LAUNCHER_PATHS`. Node comes from an absolute `GIS_LAUNCHER_NODE` path or the bundled sibling `node` or `node.exe`. It must match compile-time `GIS_LAUNCHER_NODE_SHA256`. Resolution skips `PATH` and reports `CHECK_LAUNCHER_NODE` if the executable cannot be trusted.

**Trusted Python.** The Launcher defaults to `/usr/bin/python3` on protected Unix installations. On Windows and when overriding Python on Unix, the desktop Launcher pins the trusted SHA-256 at build time with `GIS_LAUNCHER_PYTHON_SHA256` and accepts the matching canonical absolute path at runtime through `GIS_LAUNCHER_PYTHON`. Use Python 3.13+ with SQLite. The Launcher refuses an untrusted interpreter with `CHECK_LAUNCHER_PYTHON` and has no `PATH` fallback.

**Signed release selection.** An explicit directory in `policy.directory` takes precedence over `GIS_LAUNCHER_RELEASE_DIR` and restricts discovery to that directory. Otherwise, the Launcher scans signed `releases/<sha256>` directories under `GIS_LAUNCHER_RESOURCES`, `GIS_LAUNCHER_SIBLING`, and `GIS_LAUNCHER_SYSTEM_DATA` in that order. It deduplicates by digest. Choose from `list.releaseCandidates`. Version numbers are informational. `configure.policy` pins the selected `directory` and `digest`. Both `verify` and `start` recheck the binding against the signed `gis-release-manifest.v2.json`.

If the Launcher reports `RELEASE_SELECTION_REQUIRED`, select a verified candidate. For `RELEASE_DIGEST_MISMATCH`, check the selected directory against the intended digest. For `UNSAFE_RELEASE`, `CHECK_RELEASE_PATHS`, or `SIGNATURE_INVALID`, check the trusted installation and restore a verified release before retrying.

**Offline pricing.** Desktop onboarding prefills rates from `list.usage.offlinePricing` (`schemaVersion: 1`, `version: 1`, `currency: "USD"`). Rates are in billionths of a US dollar per token. You can override the context size and both rates with positive integers. Unknown models require explicit tariff confirmation (`CONFIRM_MODEL_TARIFF`). A missing tariff returns `CONFIGURE_TARIFF`.

| Model | Context (tokens) | Input rate | Output rate |
| --- | --- | --- | --- |
| `deepseek-flash` | 1,048,576 | 140 | 280 |
| `deepseek-v4-pro` | 1,048,576 | 1,740 | 3,480 |

**Timeouts.** Set `probeTimeoutMs` (default 30,000 ms) and `startupTimeoutMs` (default 60,000 ms) through Launcher core's `configure.policy` or `policy.json`. The desktop setup wizard's `InitialPolicy` rejects these extra fields. Both settings accept integers from 1,000 to 600,000 ms. Invalid values return `INVALID_TIMEOUT`. Readiness expiry returns `DSH_TIMEOUT`, with a 5,000 ms shutdown grace period. The proxy allows 10,000 ms for request headers, 30,000 ms to receive the request, and 600,000 ms for the upstream request. The policy defaults to `concurrency=4`.

1. **Policy and budget (策略与预算).** Select a verified release candidate, choose the model, review the prefilled rates, and set an optional shared spending cap.
2. **Model credential (模型凭据).** Save credentials in the system credential store and run the offline check. The separate connection probe sends a billable request.
3. **Workspace (工作区).** Enter the instance ID, select Native or OCI, and choose the container engine for OCI. Keep inputs and outputs inside the resulting workspace.
4. **Scenario preset (场景预设).** Choose one scenario and click **Create workspace (创建工作区)**. If the release has no scenarios, open the instance editor from the wizard. Use the editor to adjust packs and resolve required failures in **Environment check (环境体检)**. Click **Save and verify signature (保存并验签)**, then **Start workbench (启动工作台)**. [Host policy](../../packages/gis/launcher-core/README.md#host-policy)

**Expected result.** The Web workbench opens on the instance workspace with Flash selected.

![Configured Web workspace with Flash selected](../assets/showcase/workspace.png)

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

1. Verify the four digests (workflow graph and dependencies, inputs and parameters, pinned assets, and resource budget) plus the run revision and execution lease generation.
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
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` or POSIX private-file errors | The shared `assertPrivatePermissions` check could not establish private access to developer storage, signing keys, snapshot files, or revocation records. | Remove symbolic links and verify the expected owner UID, `0700` key directories, and `0600` private keys. POSIX failures can report `UNSAFE_DEV_EXTENSION_STORAGE`, `KEY_INVALID`, `INVALID_PAYLOAD`, or `REVOCATION_INVALID`. Run developer instances on a host that can verify POSIX ownership and permissions. |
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
- **Developer pack exclusivity.** `gis-pack-geoai-dev.dspack` and `gis-pack-workbench-all.dspack` are mutually exclusive even with developer authorization. The developer instance requires host-side POSIX private-key ownership and permissions checks.
- **Remote sensing and cloud connectors.** Fifteen deferred remote-sensing domains lack live readback evidence. The two cloud connectors appear separately from the local integrated packs. Google Earth Engine is a disabled candidate. OGC requires separate authorization and service setup. Its verified scope is synchronous Processes over loopback HTTPS. WPS remains unverified.
- **Container architecture.** `docker/build.py` accepts `--target-arch amd64|arm64` and requires the matching `docker/build-locks/<arch>.json`. An ARM64 build stops if `arm64.json` is missing.
- **Hardware verification.** Linux x86_64 has passed end-to-end verification. Fail-closed unit tests cover Windows private-permission checks, simulated credential checks, and rejection of ARM64 builds when the build lock is missing. Windows native ACL and credential handling, macOS native desktop and Keychain integration, and ARM64 container image builds await real-hardware sign-off.

Continue with [visualization and cartography](visualization-studio.md), [Creation Mode](creation-mode.md), [workflows and delivery](workflows.md), [GeoAI](geoai.md), or [domain recipes](domain-recipes.md).
