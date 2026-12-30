# master_gis

English | [中文](README.zh.md)

Master GIS Harness is an open-source GIS workbench for spatial analysis, cartography, and GeoAI. Start with a task in the Web workbench or launch an isolated instance from the Desktop Launcher. Inspect inputs, approve workflows, and reopen deliverables to check their contents.

[Quick start](#run) · [GIS workflows and manuals](#packs) · [Runtime limits](#validation) · [Harness reference and upgrade archive](#repository-layout) · [License](#license)

<a id="run"></a>

## Quick start

1. Verify and install the signed release for your platform. Open **master_gis** in the Desktop Launcher. [Install the workbench](docs/gis/operations.md#set-up-the-workbench)
2. Select a workspace and a scenario or pack, then choose **Launch master_gis**. If launch is blocked, check **Settings → Diagnostics** for the affected capability. [Launcher guide](apps/gis-launcher-desktop/README.md#quick-start)
3. Put your inputs under `data/` in the active workspace and describe the result you need. The agent checks the workspace when filenames are omitted and asks one combined question if essential decisions are missing. Review the proposed inputs and outputs before approving a write. [Data intake](docs/gis/operations.md#data-preflight-and-reprojection)

![GIS Web workbench with a workspace open](docs/assets/showcase/workspace.png)

<a id="overview"></a>

<a id="architecture"></a>

<a id="plugin-architecture"></a>

<a id="packs"></a>

<a id="core-capabilities"></a>

<a id="integrated-packs-and-manuals"></a>

## GIS workflows and workbench manuals

| Task | Manual |
| --- | --- |
| Start a workspace, prepare inputs, and resolve capability gaps | [GIS operations](docs/gis/operations.md) |
| Compare layers, attach selections to chat, and make maps in QGIS | [Data preview and cartography](docs/gis/visualization-studio.md) |
| Approve workflows, compare CSV batches, and deliver checked outputs | [Workflows and delivery](docs/gis/workflows.md) |
| Choose operators for terrain, imagery, networks, point clouds, or other data | [Domain recipes](docs/gis/domain-recipes.md) |
| Train spatial models and score frozen holdouts | [GeoAI](docs/gis/geoai.md) |
| Author, approve, and manage local extensions | [Creation Mode](docs/gis/creation-mode.md) |

The catalog contains **120 canonical entries** (30 `core`, 88 `lib`, 2 `cloud`), **158 tools**, and **110 workflow contracts**. In **Content center**, search **20 signed `.dspack` bundles** and **5 agent presets** by task and check their mount and readiness states. A deferred `lib` tool can activate on the next step, a preset is selected before the first turn, and a deployment pack change goes through the Launcher and restarts the instance. [Capability discovery and pack selection](docs/gis/operations.md#activate-domain-tools)

<a id="live-showcase"></a>

<a id="live-gis-showcase"></a>

### Example GIS tasks

- Count the buildings intersecting each parcel, retain parcels with zero matches, and map the counts.
- Review watershed layouts at print scale, then export one georeferenced GeoPDF per atlas area.
- Pick a point on a 3D terrain mesh and read its local surface coordinates in metres.

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## Safety and runtime limits

The host checks workspace access, input digests, approvals, and resource budgets. Compute workers run in isolation without network access. Doctor reports readiness for the selected host and runtime. A pack can be present while its backend is unavailable. Keep source files and write derived copies. If a source CRS is missing, confirm it before any spatial calculation. [Runtime requirements](docs/gis/operations.md#platform-maturity) · [Approval and readback](docs/gis/workflows.md#use-the-workbench-and-confirm-the-run) · [Safety guide](docs/project/SAFETY.md)

<a id="repository-layout"></a>

<a id="workbench-components"></a>

## Harness, developer reference, and upgrade archive

Master GIS Harness uses DeepSeek Harness for agent execution and durable sessions. Cordis composes GIS plugins for each deployment. Use the references below to configure the underlying Harness, extend it, or migrate an existing installation.

- [Web UI, model configuration, and integrations](docs/user/guide/index.md)
- [Harness architecture](docs/architecture.md) · [GIS services](docs/subsystems/gis.md) · [GIS plugin catalog](packages/gis/plugin-catalog/README.md)
- [Plugin development](docs/user/develop/basic/index.md) · [Deployment reference](deploy/README.md)
- [Upgrade archive by release](docs/upgrade-guide/)

<a id="run-from-source"></a>

### Source launch on Linux x86_64

Install Node.js 24.9+, the pnpm version pinned in [package.json](package.json), and the [GIS runtime dependencies](deploy/README.md). From the repository root, build the workbench, check the runtime, and start it with a dedicated workspace.

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

Open the printed local URL, select your workspace, and configure a model under **Settings → Models**. [Model configuration](docs/user/guide/providers.md)

<a id="license"></a>

## License and notices

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
