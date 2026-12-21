---
description: "Set up the GIS Launcher, make and verify a first parcel map, and request a signed extension when existing capabilities cannot fill a workflow gap."
---

# GIS quick start, onboarding and creation mode

English | [中文](operations.zh.md)

<a id="what-problems-it-solves"></a>

## What problems it solves

With the release, runtimes and model credential ready, aim to go from opening GIS Launcher to starting a workbench in five minutes. Make a first parcel map from synthetic data in an isolated workspace. The launcher keeps the model credential on the host and accounts for model use across instances under one shared policy. Enable `lib/` tools as needed and request creation mode for a confirmed capability gap.

**Contents**

- [What problems it solves](#what-problems-it-solves)
- [Prepare data and activate capabilities](#choose-and-verify-packs)
- [Ask the AI directly](#ask-the-ai-directly)
- [Use the workbench and review approvals](#use-the-workbench-and-review-approvals)
- [Verify deliverables and scientific limits](#execute-and-deliver)
- [Recover from common errors](#recover-from-common-errors)

<a id="choose-and-verify-packs"></a>

## Prepare data and activate capabilities

Install the signed release with the separately trusted launcher and keep the absolute version directory returned by `install`. The launcher verifies the release with its pinned Ed25519 publisher key and checks the declared SHA-256 digests. Set `GIS_LAUNCHER_TRUSTED_DIR` to the matching read-only launcher directory and use Node.js 24.9+ and Python 3.13+ with SQLite. Use Native on Linux or OCI with a local Linux container engine and the required images. On Windows and macOS choose OCI. Verify desktop readiness on the target Mac. [Release installation](../../scripts/gis-pack/README.md) · [Desktop setup](../../apps/gis-launcher-desktop/README.md#host-setup)

### Complete the four-step wizard

The desktop launcher uses Chinese labels. On first launch, follow these steps.

1. **首次设置 · 策略与预算** (Policy and budget). Enter the installed release path, DeepSeek model ID, context limit and integer input and output rates in billionths of a currency unit per token. Set the shared cap in the same currency units, or leave it blank for uncapped accounting. Choose **继续到模型凭据**.
2. **首次设置 · 模型凭据** (Model credential). Store the key in the OS credential store as service `gis-launcher-core`, account `deepseek`, or use the Windows generic entry `gis-launcher-core/deepseek`. **保存策略并离线检查** saves the initial policy via `configure` and checks the credential and tariff via offline `probe`. **探测连接（计费）** optionally sends a billable request through the shared budget. Choose **继续到工作区** after the offline check passes. [Host policy](../../packages/gis/launcher-core/README.md#host-policy)
3. **首次设置 · 工作区** (Workspace). Enter a new instance ID such as `first-map` and select the runtime and, for OCI, the engine. The launcher uses `instances/<ID>/workspace` under its private data root. Choose **继续到场景预设**.
4. **首次设置 · 场景预设** (Scenario preset). Choose **地块制图** for the first map, then **创建工作区**. If the release has no presets, choose **打开实例编辑器** and select the installed `gis-pack-vector-data` and `gis-pack-cartography-pro` packs. Choose **创建实例** to create the workspace.

After editing host `policy.json`, quit and reopen the entire launcher to apply the new policy. Stopping and starting one workbench leaves the shared proxy and usage ledger on the previous budget.

### Check the host

Under **环境体检**, choose **重新检查** to run the launcher's `gis-doctor` action. Resolve required failures before launch. Required checks cover the host runtime, keyring, free disk space and the selected mode. Native checks Bubblewrap and the GDAL Python raster bindings. OCI requires the selected Docker or Podman engine to be ready with a Linux backend. Optional failures show **环境就绪 · 可选功能受限** when required checks pass. Use **复制** beside the command for your platform. From a checkout, run `node scripts/gis-doctor/cli.mjs --profile all --human` at the repository root to check source profile dependencies. [Profile diagnostic CLI](../../scripts/gis-doctor/README.md#run-diagnostics)

| Check | Platform fix shown by the launcher |
| --- | --- |
| Required Native GDAL Python bindings | Fedora or Debian/Ubuntu · `sudo dnf install python3-gdal` or `sudo apt install python3-gdal` |
| Required OCI engine when using Podman on Windows or macOS | `podman machine start` for an installed engine with a configured VM |
| Optional Linux Xpra and HTML5 client for interactive QGIS | Fedora · `sudo dnf install xpra` and `sudo dnf install xpra-html5`. Debian/Ubuntu · `sudo apt install xpra` and `sudo apt install xpra-html5` |
| Optional host `gdal_translate` for manual raster conversion | Fedora · `sudo dnf install gdal`. Debian/Ubuntu · `sudo apt install gdal-bin`. macOS · `brew install gdal`. Windows with Conda · `conda install -c conda-forge gdal` |

<a id="activate-domain-tools"></a>

### Choose a scenario and opt into domain tools

The signed release supplies up to six scenario presets. Each composes packs suited to a specific job and shows examples of its `lib/` dependencies.

| Launcher preset | Task | Pack ID |
| --- | --- | --- |
| 可达性分析 | Network access and service areas | `gis-pack-scenario-accessibility` |
| 航测重建 | Aerial image reconstruction and point clouds | `gis-pack-scenario-aerial-reconstruction` |
| 变化检测 | Compare imagery from different dates | `gis-pack-scenario-change-detection` |
| 地块制图 | Overlay parcel data and make a map | `gis-pack-scenario-parcel-map` |
| 测量建模 | Process survey results and build 3D models | `gis-pack-scenario-survey-model` |
| 流域制图 | Delineate watersheds and make thematic maps | `gis-pack-scenario-watershed-map` |

The default `gis-core` profile starts with its on-demand library unloaded. Look up ownership in [`lib/index.json`](../../lib/index.json). Once the profile or selected packs allow a domain, the agent can use `gis_set_active_tools` with canonical tool names to replace its selection for the next model step.

<a id="approve-and-activate-extensions"></a>

Creation mode needs a release staged with `--include-dev` and a separate dev-auth grant each time you verify or start an instance with `gis-pack-geoai-dev`. Select the developer pack separately from the full-workbench pack. In a source deployment, the `gis-dev-authoring` profile requires `GIS_AUTHORIZE_GEOAI_DEV=1`. [Extension authoring](../../packages/gis/agent-plugin-creation/README.md)

### Copy the parcel-map starter data

After creating the workspace, copy the deterministic synthetic sample from the signed release on the host. It contains `entrances.gpkg`, `flood.gpkg`, `dem.tif` and `dem-style.json`. The spatial files use `EPSG:32654` in metres. The wizard creates the workspace. The host copy helper provisions the sample.

Replace both arguments with absolute paths on your host. Use the version directory from `install` and a real, non-hidden workspace that your application has authorized for writes. The helper creates `parcel-map-starter` exclusively and refuses existing files, directories and links at that destination. [Starter data and map inputs](../../packages/gis/map-production/README.md)

```sh
node --input-type=module -e "
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [release, workspace, directory] = process.argv.slice(1)
const helper = join(release, 'runtime/packages/gis/map-production/lib/copy-starter.js')
const { copyStarterDataset } = await import(pathToFileURL(helper).href)
console.log(copyStarterDataset(workspace, directory))
" "<installed-release>" "<workspace>"
```

In the launcher, choose **保存并验签**, then **启动工作台**. Use the instance workspace for the session. The first-map path requires a working PyQGIS/GDAL backend and fonts that cover the Chinese title and legend. [Map runtime requirements](../../packages/gis/map-production/README.md)

<a id="ask-the-ai-directly"></a>

## Ask the AI directly

Paste a prompt into the workbench. The map is a three-minute exercise once its sample, model and tools are ready. Model response time and local processing time vary.

**Make the first map**

> In this workspace, use the parcel-map-starter data. Buffer the entrances layer by 50 m without dissolving and save buffers.gpkg. Intersect it with the flood layer in flood.gpkg and save flood-exposure.gpkg. Overlay that result on dem.tif using dem-style.json and make a fixed-layout flood-exposure.png titled 地块入口洪水风险图. Export parcel-delivery.zip in bundle-mixed-v1 mode using the intersection and PNG producer call IDs. Report the output paths, CRS and intersection count. Use fresh output names if a destination already exists.

**Check the environment and capabilities**

> Check the GIS capabilities admitted in this session and report the host readiness observation and its freshness. Identify any missing prerequisite for the parcel map. If readiness is unknown or expired, tell me what to check in the launcher. Keep this check read-only.

**Discover opt-in domains**

> Find the installed lib/ capabilities for map production and terrain derivation. Tell me which tools are available now, which need activation on the next step, and which pack or authorization I would need. Ask me before changing the tool selection.

**Plan a gap and request creation**

> Assess the capability wet-grid-persistence for counting grid cells that meet a monthly rainfall threshold at least nine months a year. First check for an admitted tool or approved extension, then look for an eligible lib/ tool. If discovery confirms the capability is missing, prepare a creation-mode request for a workflow draft with the input, threshold, units and sample checks. Stop for developer authorization and human review. If the trusted host supports draft backfill, ask it to bind only the approved signed snapshot and return the run for fresh workflow approval. Report any unknown or forbidden status and stop there.

<a id="use-the-workbench-and-review-approvals"></a>

## Use the workbench and review approvals

**Read the result cards.** In Simplified Chinese, GIS cards such as **矢量处理与空间关联**, **地图制作** and **GIS 成果交付** display status, available verified facts and output paths. Expand **原始参数与输出** to inspect the collapsed parameters and JSON result.

**Read capability guidance.** The read-only **GIS 能力引导** card shows currently admitted tools, candidates and gap assessments. A candidate is a suggestion to check eligibility. Use the launcher main window for pack changes. Session tool selection applies only to already authorized tools.

![GIS capability guidance showing available, activatable and missing capabilities](../assets/manual/manual-capability-guidance.png)

**Bring a selection into chat.** In the vector preview, pick a feature and use **添加选择到对话** (Attach selection) to add its reference to the message draft. Review the draft and send it when ready. The recording shows this interaction with a separate vector dataset.

![Picking a feature in the vector preview and adding the selection to a chat draft](../assets/manual/manual-demo-vector-selection.webp)

**Review workflow approval.** In the Workflow tab, check the four digests in **Digests awaiting approval** (待批准的运行摘要). They identify the graph (`graphDigest`), parameters (`paramsDigest`), asset snapshot (`assetSnapshotDigest`) and resource budget (`budgetDigest`). Use **Copy** for the full values. Review the displayed `revision` and `leaseGeneration`, then choose **Approve**. The Host checks all six values against the current run. If they change, review the refreshed run before approving again. [Workflow approvals](workflows.md)

**Switch packs in the launcher.** Select the instance from **本地实例** and use **停止工作台** if it is running. Edit the choices under **均衡整合包**, then choose **保存并验签** and **启动工作台**. The developer pack prompts separately for authorization at verification and startup. A grant applies to that operation only.

<a id="execute-and-deliver"></a>

## Verify deliverables and scientific limits

Inspect the files and receipts from the same session before sharing your result.

| Result | What to check |
| --- | --- |
| GeoPackage and PNG | The sample intersection in `flood-exposure.gpkg` has two features in `EPSG:32654`. Open `flood-exposure.png` and check the 1260 × 840 image, title, legend and outlined intersections on the DEM. |
| Hybrid ZIP | For `gis.delivery.export` in `bundle-mixed-v1` mode, `callId` is the intersection producer ID and `mapCallId` is the PNG producer ID. Check `data/source.gpkg`, `map/map.png`, `report.json` and `MANIFEST_SHA256.json` in `parcel-delivery.zip`. Match the packaged file hashes and their producing IDs to the manifest and receipts. |

Use files and working directories under the authorized workspace. Keep the session path within it free of dot-prefixed components. Metadata indexing refuses hidden session subdirectories. The sample checks buffering, overlay, map production and delivery. Use validated data, CRS, units and appropriate quality checks before drawing conclusions about real flood exposure. [Delivery formats and receipts](../../packages/gis/delivery-export/README.md)

Discovery reads a private doctor snapshot in read-only mode. Its readiness observation expires after one minute by default. The Host can configure a time to live (TTL) up to 15 minutes. Expired readiness is unknown until refreshed. Use **重新检查** in the launcher and query again. [Doctor snapshot settings](../../packages/preset/gis-context-bridge/README.md)

For creation mode, the trusted Host trials candidate operator or codec code offline. After a passing trial and explicit human approval, it signs the reviewed payload with Ed25519. Execution verifies the signature, payload and live selection. The signed revocation log and separately protected checkpoint block revoked snapshots and stale log restores. An intentional rollback selects an eligible, verified snapshot from history. [Signing, revocation and rollback](../../packages/gis/agent-plugin-creation/README.md)

A trusted Host integration can backfill the exact signed snapshot into the original live session draft. The draft and handoff stay in memory. Successful backfill creates a run awaiting fresh approval in the existing SQLite v4 workflow store. Review the snapshot identity in the workflow and approve the new run. [Workflow storage and controls](../../packages/schedule/schedule/README.md)

<a id="pin-hot-plug-assets"></a>

An asset snapshot pins data such as styles and rules for repeatable work. Pin it separately from an executable extension. [Asset registry](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## Recover from common errors

| Symptom | Recovery |
| --- | --- |
| `FULL_LAUNCHER_RESTART_REQUIRED` or the budget still shows the old cap | Finish active work, quit the entire launcher and reopen it. Check the cap under **代理用量** before resuming. |
| `xpra`, `xpra-html5` or `gdal_translate` is missing | Continue the parcel-map exercise when the required runtime and map backend pass. For interactive QGIS or host raster conversion, install the relevant optional dependency and choose **重新检查**. |
| Hidden workspace path rejected | Use the instance workspace itself or a visible child within the authorized workspace, such as `projects/first-map`. Reopen the session there and retry on the approved files. |
| Developer pack is absent or authorization is refused | Use a trusted release staged with `--include-dev`. Select **GeoAI 开发 · 需授权** outside the full-workbench composition, then confirm verification and startup separately. |
| Starter copy returns `EEXIST` | Keep the existing destination. Reuse it if it is the intended sample, or rerun the copy command with a new ASCII child name such as `parcel-map-retry` as the third argument. Update the prompt paths to match. |
| `CREDENTIAL_UNAVAILABLE` or `CONFIGURE_TARIFF` | Unlock the current user's credential store and verify the entry name and model ID. Check that the policy has a valid rate for that model. After changing an existing policy, restart the entire launcher and repeat the offline check when using the wizard. |
| `PROBE_FAILED` or `BUDGET` | Check network access, model availability, pending charges and remaining budget in **代理用量** before retrying the billable probe. The policy reserves against the model context limit and higher token rate. |
