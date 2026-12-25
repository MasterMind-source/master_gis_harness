# Master GIS Harness

**An open-source AI workbench for geospatial engineering. Describe the job, review the proposed run and open the checked maps, data and reports.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

English | [中文](README.zh.md)

[Quick start](#run) · [Capabilities](#overview) · [Offline packs and manuals](#architecture) · [Showcase](#live-showcase) · [Safety and limits](#validation) · [License](#license)

<a id="run"></a>

## Quick start

1. Install a signed release with a trusted GIS Launcher obtained separately. Use Native with Bubblewrap on Linux, or OCI with a container engine and the required images. Use OCI on Windows and macOS. [Release installation](scripts/gis-pack/README.md) · [Launcher setup](apps/gis-launcher-desktop/README.md#host-setup)
2. In the Launcher, set the model and spending policy, save the provider credential in the system credential store and create an instance with its own workspace. Choose the packs for the job, run the environment check and verify the release and packs before starting the workbench. [Four-step setup](docs/gis/operations.md#choose-and-verify-packs)
3. Open the Web workspace on copies of your data. Ask the assistant to check the layers' coordinate systems and geometry first. Review the run before allowing it and reopen the output files to check the result. [Result cards and approvals](docs/gis/operations.md#use-the-workbench-and-review-approvals)

![GIS Web workspace with DeepSeek Flash selected](docs/assets/showcase/workspace.png)

<a id="run-from-source"></a>

### Run from source on Linux x86_64

Prepare Node.js 24.9 or later, the pnpm version pinned in [package.json](package.json), and the [GIS runtime dependencies](deploy/README.md). From the checkout, build and check the environment, then open a source profile with a dedicated workspace.

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

Open the local URL printed by `dsh`, select your workspace and configure your provider under **Settings → Models**. [Source profiles and deployment](deploy/README.md)

<a id="overview"></a>

## What you can do

- **Inspect, join and map spatial data.** Check coordinate systems, attach features selected in the map or table, and use local GIS engines for overlays, spatial statistics and QGIS cartography.
- **Compare workflows across datasets.** Read scientific grids and spatial tables, review workflow nodes and compare batch results. Export an engineering ZIP with checked outputs or an RO-Crate with the workflow, receipts and data digests.
- **Explore terrain and plan GeoAI experiments.** Open a WebGL2 terrain mesh or prepare spatial splits for remote-sensing and tabular models. Follow approved training in the monitor and score the geographic holdout separately on CPU.
- **Author, approve, and manage local extensions.** In an authorized developer instance, draft a Python operator, custom reader, or QGIS script or model, run an offline trial, sign and mount the approved snapshot with an instance-isolated Ed25519 key, discover and run it in a fresh session, and revoke it when retired.

<a id="architecture"></a>

## Offline packs and manuals

<a id="plugin-architecture"></a>

<a id="packs"></a>

The **20 signed offline `.dspack` packs** include foundation, domain and extension packs, as well as scenario and workbench collections that combine them. Start with a pack for your task. The workbench discovers and mounts additional authorized tools from the selected packs as needed. [Pack selection](docs/gis/operations.md#activate-domain-tools) · [Plugin catalog](packages/gis/plugin-catalog/README.md)

- [GIS quick start, onboarding and creation mode](docs/gis/operations.md)
- [Urban vector analysis, spatial statistics and cross-run comparison](docs/gis/vector-analytics.md)
- [Terrain, hydrology, thematic cartography and QGIS Studio](docs/gis/qgis-studio.md)
- [Scientific data, batch aggregation and research reproducibility](docs/gis/workflows.md)
- [Multi-source remote sensing and GeoAI modeling and evaluation](docs/gis/geoai.md)
- [3D point clouds and geodetic surveying](docs/gis/3d-survey.md)

<a id="live-showcase"></a>

## From a chat request to a checked result

The examples use live `deepseek-flash` conversations. Flash plans, requests tool actions and explains results. The user decides whether to approve the proposed workflow. The host executes allowed steps and checks the resulting files. [Full showcase and original prompts](docs/showcase.md)

**Lower Manhattan parcels.** The thematic map shows the number of buildings intersecting each parcel and keeps parcels with zero intersections. Flash explains how to read the published map.

![Lower Manhattan building counts by parcel and the Flash explanation](docs/assets/showcase/parcel-map.png)

**Minjiang watershed atlas.** Flash reviews attached map drafts, adjusts layers and layout, and exports georeferenced PDF pages for Wenchuan and Dujiangyan. The host checks and combines the two pages.

![Minjiang atlas visual review, terrain previews and georeferenced pages](docs/assets/showcase/watershed-map-review.webp)

**New York terrain.** Open, rotate and zoom a WebGL2 terrain mesh with 23,562 checked triangles. Surface picks return local metre coordinates on the mesh.

![WebGL2 terrain mesh open next to the Flash conversation](docs/assets/manual/terrain-viewer.png)

**Local GIS extension lifecycle.** In an authorized developer instance, Flash authors a Sichuan station-summary Python operator, passes an offline trial, signs and mounts the approved snapshot, discovers and runs it in a fresh session across 843 stations, and verifies `EXTENSION_REVOKED` after lock-scoped revocation.

![Local extension publish, lock-scoped revoke, and post-revoke block in Flash conversations](docs/assets/showcase/extension-creation-loop.webp)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## Safety and runtime limits

- **Sandboxed compute.** Supported jobs run in disposable network-isolated Bubblewrap or OCI sandboxes. The signed launcher keeps provider credentials on the host. Live model requests send prompts and any attached context to the configured provider and can incur charges. [Safety guide](docs/project/SAFETY.md)
- **Four-digest approval.** The user reviews digests for the workflow graph, parameters, pinned assets and resource budget. The approval also binds the revision and execution lease generation. Changes to the approved scope require fresh approval. [Workflow approvals](docs/gis/workflows.md#use-the-workbench-and-confirm-the-run)
- **Three Ed25519 trust domains.** Publisher releases, developer-test packs and locally authored extensions use separate trusted keys. GeoAI developer access requires a separate grant and a separate instance from the flagship pack, with per-instance `0700`/`0600` local extension keys and optional `--check-runtime` archive verification before signing. GPU training uses approved drivers under a host lease. [Extension and runtime requirements](docs/gis/geoai.md#honest-boundaries-and-advanced-tips)
- **Zero-pickle GeoAI evaluation.** The offline CPU evaluator scores published JSON tabular models or ONNX vision models against a frozen geographic holdout. A completed Sichuan water-change run missed all eight labeled changes and scored zero F1 and IoU on that holdout. Use independent scores and sample counts when deciding where a model is suitable. [Read the training and holdout results](docs/gis/geoai.md#interpret-offline-evaluation)
- **Environment-dependent capabilities.** QGIS Mode B serves background preview and Processing on a configured host. Mode A desktop streaming requires QGIS, Xvfb and HTML5-capable Xpra. Dense reconstruction needs compatible photogrammetry engines. The cloud connectors are cataloged separately from the 20 local packs. [QGIS requirements](docs/gis/qgis-studio.md#stream-the-optional-mode-a-desktop) · [3D requirements](docs/gis/3d-survey.md#honest-boundaries-and-advanced-tips)

<a id="repository-layout"></a>

## Workbench components

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). Explore the [GIS services](docs/subsystems/gis.md), [Desktop Launcher](apps/gis-launcher-desktop/README.md) or [deployment options](deploy/README.md).

<a id="license"></a>

## License and notices

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
