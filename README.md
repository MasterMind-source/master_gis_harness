# master_gis

**Master GIS Harness is an open-source geospatial AI workbench for production analysis, cartography, and GeoAI.** Inspect spatial data, build and approve repeatable workflows, and deliver verified maps, datasets, and run records from one workspace.

English | [中文](README.zh.md)

[Core capabilities](#overview) · [Integrated packs and manuals](#architecture) · [Quick start](#run) · [GIS examples](#live-showcase) · [Safety and runtime limits](#validation) · [License](#license)

<a id="overview"></a>

## Core capabilities

The Desktop Launcher verifies signed deployments and opens a private workspace in the Web workbench. The agent plans work and requests tools. Host services check workspace access, coordinate reference systems (CRS), units, and resource budgets before approved jobs run in isolated workers.

### 1. Spatial Agent Loop & Task Planning

The Web workbench and Desktop Launcher support light and dark themes and respect the system's `forced-colors` palette. GIS panel text and status labels meet WCAG AA contrast requirements in both themes. Open **Content center** to inspect the selected packs, available tools, and local extensions. In an authorized developer instance, Creation Mode can draft and trial Python operators, custom codecs, and QGIS scripts or models offline. After approval, the host signs and mounts them locally.

### 2. Spatial Data Formats, Core Operators & Cartography

Preview 2D vector layers and rasters with theme-aware maps and band histograms. Attach selected features to a session or inspect terrain and point clouds in 3D. Run vector overlays, terrain and hydrology analysis, remote sensing, surveying, and spatial statistics. Style and label thematic maps, lay out GeoPDF atlases, and export statistical charts.

### 3. Node Workflows, Batch Processing & Reproducible Delivery

Connect analysis and cartography steps in a visual workflow DAG and resume CSV batches from checkpoints. The workflow store uses SQLite (`SCHEMA_VERSION = 4`). Reopen a saved Session in format v4 to revisit its workflow runs and receipts. After independent output readback, deliver checked files in an engineering ZIP or package input digests, workflow parameters, and receipts in an RO-Crate.

### 4. GeoAI Modeling, Training & Evaluation

Prepare imagery and tabular datasets with geographic splits. Train on NVIDIA CUDA through the approved trainer under an exclusive GPU lease and monitor live metrics in the workbench. After separate approval, score published ONNX vision models or JSON tabular models on a frozen geographic holdout in an independent offline CPU worker.

### 5. QGIS Studio & Open-Source Geospatial Ecosystem

Use PyQGIS Mode B for headless preview and Processing, including layer styles, attribute selection, and layouts. Optional Mode A streams the native QGIS desktop on a configured Linux host with Xvfb and HTML5-capable Xpra. The native Linux backend uses Bubblewrap for supported GDAL/OGR, PyQGIS, PDAL, and GRASS jobs. Docker uses approved local OCI images. The `cpu` image runs general GIS jobs, `saga` runs SAGA GIS, and `sci` handles scientific formats and analysis. The `gpu` image runs the approved NVIDIA CUDA trainer, and `eval` scores holdouts independently on CPU.

<a id="architecture"></a>

## Integrated packs and manuals

<a id="plugin-architecture"></a>

<a id="packs"></a>

The catalog has **120 canonical entries** (30 `core`, 88 `lib`, 2 `cloud`), **158 tools**, and **110 workflow contracts**. Deploy with **20 signed `.dspack` bundles** and **5 compiled presets**. The selected packs determine which tools the workbench can discover and mount on demand. Host policy separately controls file access and execution. [Pack selection](docs/gis/operations.md#activate-domain-tools) · [Plugin catalog](packages/gis/plugin-catalog/README.md)

Read the [Web workbench user guide](docs/user/guide/index.md) for a first task, or choose a GIS manual by goal.

| Goal | Manual |
| --- | --- |
| Install, choose packs, and diagnose a runtime | [GIS operations](docs/gis/operations.md) |
| Inspect layers, work in QGIS, and produce maps | [Visualization and cartography](docs/gis/visualization-studio.md) |
| Author and manage local extensions | [Creation Mode](docs/gis/creation-mode.md) |
| Approve workflows, run batches, and export results | [Workflows and delivery](docs/gis/workflows.md) |
| Train and evaluate spatial models | [GeoAI](docs/gis/geoai.md) |
| Choose operators for a domain or format | [Domain recipes](docs/gis/domain-recipes.md) |

<a id="run"></a>

## Quick start

1. Verify the platform archive against the publisher's digest and run the installer with the bundled Node.js. Open the Desktop Launcher from the installed release. [Install the workbench](docs/gis/operations.md#set-up-the-workbench)
2. In the Launcher, enter your provider key in the system password dialog when prompted. Select a workspace and a scenario or pack, then choose **Launch master_gis**. If launch is blocked, check **Settings → Diagnostics**. [Launcher guide](apps/gis-launcher-desktop/README.md#quick-start)
3. In the Web workbench, select the workspace and preview a copy of a dataset. Ask the agent to inspect its CRS and geometry before drafting a workflow. Review the approval and reopen the outputs after execution. [Run a GIS task](docs/user/guide/index.md#run-a-task)

![GIS Web workbench with a workspace open](docs/assets/showcase/workspace.png)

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

<a id="live-showcase"></a>

## Live GIS showcase

- **Parcel analysis.** Count buildings intersecting each Lower Manhattan parcel, retain zero counts, and map the result.
- **Watershed atlas.** Review and refine the layouts for Wenchuan and Dujiangyan, then deliver georeferenced GeoPDF pages.
- **Terrain inspection.** Open a 3D terrain mesh and pick surface points to read their local coordinates in metres.

[GIS showcase and example prompts](docs/showcase.md)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## Safety and runtime limits

- **Runtime readiness.** Doctor v2 checks six capability tiers and reports live Resource Broker capacity and stale lease counts when available in the signed Launcher. On Linux Docker, its GPU probe can use a CDI-free device mapping fallback. GPU readiness requires a CUDA computation in the approved image. Windows and macOS Launcher deployments require a Linux OCI engine. [Environment setup](docs/gis/operations.md#platform-maturity)
- **Approval and isolation.** The host binds workflow approval to four digests covering the graph, parameters and inputs, pinned assets, and resource budget. It also checks the run revision, lease generation, and deployment identity. Approved compute workers run without network access. Worker failures report structured codes, phases, reasons, and allowed details from a closed schema. [Workflow approvals](docs/gis/workflows.md#use-the-workbench-and-confirm-the-run)
- **Scoped map delivery.** The cartography exporter checks that the exact `layout.png` belongs to the completed call in the invoking Session and matches the receipt and its manifest. It checks the file size, digest, and PNG signature before adding the image to a standalone ZIP. [Cartography export](packages/gis/delivery-export/README.md)
- **Trust, network access, and credentials.** Publisher releases, developer-test packs, and local extensions use three separate pinned Ed25519 trust domains. Public web fetches and dataset downloads enforce SSRF checks for both IPv4 and IPv6, including redirects. The Launcher uses the OS credential store or an explicitly authorized Linux memory-only mode. Only the host proxy uses the credential at runtime. Model requests send prompts and attached context to the configured provider. [Safety guide](docs/project/SAFETY.md) · [Launcher credential policy](packages/gis/launcher-core/README.md#host-policy)

<a id="repository-layout"></a>

## Workbench components

Master GIS Harness uses [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) for agent execution and durable Sessions and [Cordis](https://github.com/cordiverse/cordis) to compose GIS plugins by deployment. [GIS services](docs/subsystems/gis.md) · [Desktop Launcher](apps/gis-launcher-desktop/README.md) · [Deployment](deploy/README.md)

<a id="license"></a>

## License and notices

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
