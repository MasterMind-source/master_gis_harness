# Master GIS Harness

**An open-source AI workbench for geospatial engineering with five core capabilities and a full catalog of 20 signed integrated packs.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![20 signed packs](https://img.shields.io/badge/integrated_packs-20-21618c)](#packs)

English | [中文](README.zh.md)

[Core capabilities](#overview) · [Integrated packs and manuals](#architecture) · [Quick start](#run) · [Live showcase](#live-showcase) · [Safety and limits](#validation) · [License](#license)

<a id="overview"></a>

## Core capabilities

Master GIS Harness pairs AI planning with geospatial engines, visual workflows, GeoAI pipelines, and QGIS Studio. Approval-gated compute and write jobs go through spatial preflight, human approval, sandboxed execution, independent readback, and traceable delivery.

### 1. Spatial Agent Loop & Task Planning

- **Spatial context and tool discovery.** Manages project sessions and workspace metadata. Tool availability depends on pack selection, configuration, and authorization. The Agent can receive selections from the 2D map and surface points picked on 3D terrain.
- **Long-session context.** The model’s view of history replaces eligible historical code and large payloads with read-back references. GIS sessions compact automatically with deterministic redaction and re-project verified GIS state on every request.
- **Spatial preflight and safe execution.** Read-only discovery inspects available data and tools. Host services manage workspace access and check CRS, units, and resource budgets. Approved compute and write jobs use network-isolated workers, with independent readback and traceable receipts.
- **Self-extending Creation Mode.** When a required format or algorithm is missing, the AI drafts a Python operator, custom codec, or QGIS script/model, verifies it in an offline trial sandbox, and—after single-use approval—signs and hot-mounts it locally with zero restart, cross-session discovery, and lock-scoped revocation.

### 2. Spatial Data Formats, Core Operators & Cartography

- **Multi-source formats and streaming compute.** Supports GeoTIFF, Shapefile, GeoPackage, and LAS/LAZ. The scientific OCI runtime handles built-in NetCDF, HDF5, Zarr, COG, and GeoParquet decoding, including time slicing and QA masks. Tiled processing supports large rasters on standard workstations.
- **Full-domain spatial and scientific operators.** Packages 118 local plugin modules (30 core + 88 on-demand library domains) spanning vector/raster analysis, topology and projection, terrain/hydrology, multi-source remote sensing (spectral, change detection, SAR, hyperspectral, LiDAR), surveying adjustment, photogrammetry, 3D point clouds, and network/trajectory analysis, paired with an offline scientific container for time-series trends, spatiotemporal validation, conservative resampling, and kriging.
- **Multi-feature map selection.** The dataset pane (`DatasetPane`) attaches multiple features from one layer within per-turn and per-snapshot budgets.
- **Cartography and publication charts.** Produces thematic classifications, smart labeling, multi-page georeferenced GeoPDF atlases with configurable `smart`, `even`, or `all` page checks, and publication-grade statistical charts (scatter density, time series, boxplots, error distributions, feature importance/PDP in PNG/SVG/PDF).

### 3. Node Workflows, Batch Processing & Reproducible Delivery

- **Visual node workflows.** Provides a ComfyUI-style node canvas chaining spatial analysis, cartography, QGIS Processing, and custom operators into end-to-end DAGs with schema-driven parameter forms, incremental recomputation, and single-node inspection.
- **Run monitoring and receipts.** The workbench polls lightweight run summaries (`getRunSummary`) and opens verified node receipts and native facts on demand (`listNodeEvidence`). The workflow SQLite schema version (`SCHEMA_VERSION`) is 4.
- **Table-driven multi-dimensional batching.** Imports CSV/Manifest tables keyed by composite identifiers (such as product × year × region/station) with checkpoint resume, skip-on-failure, and cross-run comparison tables.
- **Dual engineering and research delivery.** Exports an engineering ZIP (checked data, maps/atlases, charts, and QC reports) or an RO-Crate 1.1 research archive pinning input digests, workflow graphs, parameters, receipts, and runtime versions.

### 4. GeoAI Modeling, Training & Evaluation

- **Spatial vision and tabular modeling.** Covers imagery tiling, leak-free geographic splits, projection mosaics, vision training (detection, classification, segmentation, pixel regression), and tabular spatial machine learning with feature attribution.
- **Hardware adaptation and VRAM governance.** Detects local CPU, RAM, and NVIDIA CUDA GPUs, proposes budget-fit training configs, and enforces single-process GPU leases and telemetry checks against OOM.
- **Training monitoring.** The Web panel follows live training metrics through session-authorized RPC with bounded metric storage, reads, and chart points.
- **Offline zero-pickle evaluation.** Scores published ONNX vision models and JSON tabular models on frozen geographic holdouts inside an offline CPU sandbox with zero pickle deserialization risk.

### 5. QGIS Studio & Open-Source Geospatial Ecosystem

- **Embedded QGIS Studio.** Embeds a PyQGIS interactive preview and attribute workspace supporting layer styling, filter expressions, map-table selection sync, print layout tuning, multi-project switching, and crash draft recovery, with optional on-demand native Mode A desktop streaming.
- **QGIS Processing expansion and hot-plugging.** Extends common QGIS Processing families (including multi-output hydrology) and supports hot-plugging styles (`.qml`), layout templates (`.qpt`), and sandboxed custom scripts and `.model3` models.
- **Open-source engine integration and pack distribution.** Integrates GDAL/OGR, GRASS GIS, SAGA GIS, WhiteboxTools, PDAL, OTB, COLMAP, OpenDroneMap, RTKLIB, and PostGIS for local deployment. The full catalog contains **20 signed integrated packs (`.dspack`)**.

<a id="architecture"></a>

## Integrated packs and manuals

<a id="plugin-architecture"></a>

<a id="packs"></a>

The catalog contains 120 canonical entries (30 core, 88 library, and 2 cloud), with 158 tool declarations (157 local and one cloud) and 110 workflow contracts. Its **20 signed integrated packs (`.dspack`)** organize the 118 local modules into foundation, domain, extension, scenario, and full-workbench bundles. Default release staging excludes the developer pack. Append `--include-dev` to `stage` to include it. The workbench discovers and mounts authorized tools from the selected packs on demand. [Integrated pack selection](docs/gis/operations.md#activate-domain-tools) · [Plugin catalog](packages/gis/plugin-catalog/README.md)

| Pillar | Primary integrated packs | Manual |
| --- | --- | --- |
| 1. Workbench setup and Agent loop | `gis-pack-foundation` | [GIS Quick Start and Environment Setup](docs/gis/operations.md) |
| 2 & 5. Map interaction and cartography | `gis-pack-cartography-pro`, `gis-pack-qgis`, `gis-pack-3d-pointcloud` | [Data Visualization, Interaction and Cartography](docs/gis/visualization-studio.md) |
| 1. Creation Mode and local extensions | `gis-pack-geoai-dev` | [Creation Mode and Extension Management](docs/gis/creation-mode.md) |
| 3. Node workflows, batching and delivery | `gis-pack-foundation`, `gis-pack-geoai-dev` | [Computation Workflows, Batching and Reproducible Delivery](docs/gis/workflows.md) |
| 4. Spatial modeling and offline evaluation | `gis-pack-remote-sensing`, `gis-pack-scenario-change-detection`, `gis-pack-geoai-dev` | [GeoAI Spatial Modeling and Offline Evaluation](docs/gis/geoai.md) |
| 2 & 5. Spatial and scientific operators | `gis-pack-vector-data`, `gis-pack-terrain-hydro`, `gis-pack-spatial-analytics`, `gis-pack-scenario-aerial-reconstruction`, `gis-pack-geodesy-survey` | [Domain Computation Recipes](docs/gis/domain-recipes.md) |

<a id="run"></a>

## Quick start

1. **Install from the platform archive.** Verify the publisher’s archive digest, then use the bundled Node to run the first-run installer. It installs the signed release in your private application data directory. Open the included GIS Launcher and select the verified release. [Release installation](docs/gis/operations.md#set-up-the-workbench)
2. **Set up the instance and check the environment.** Choose a model, review the offline rates and budget, and save the key in the system credential store. Create a workspace from a scenario, run Doctor, verify signatures, and start the workbench. Open the right-sidebar **Content center** to inspect available capabilities and extensions. [Doctor and platform support](docs/gis/operations.md#choose-and-verify-packs) · [Content center](docs/gis/creation-mode.md#gis-content-center)
3. **Run, approve, and verify.** Work on copies of your data. Inspect CRS and geometry first, review approval digests before execution, and reopen output files independently. [Approvals and verification](docs/gis/operations.md#use-the-workbench-and-review-approvals)

![GIS Web workspace with DeepSeek Flash selected](docs/assets/showcase/workspace.png)

<a id="run-from-source"></a>

### Source launch on Linux x86_64

Install Node.js 24.9+, the pnpm version pinned in [package.json](package.json), and the [GIS runtime dependencies](deploy/README.md), then build, run the doctor check, and start a dedicated workspace:

```sh
pnpm install --frozen-lockfile
pnpm run build --serial
node scripts/gis-doctor/cli.mjs --profile all --human
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

Open the printed local URL, select the workspace, and configure your model provider under **Settings → Models**. [Deployment guide](deploy/README.md)

<a id="live-showcase"></a>

## Live GIS showcase

All examples below come from real `deepseek-flash` sessions where Flash plans, requests tool calls, and explains checked outputs while the host enforces approval, sandbox execution, and independent readback. [Full showcase and prompts](docs/showcase.md)

- **Local extension lifecycle (Pillar 1).** In an authorized developer instance, Flash authors a Sichuan station-summary Python operator. The host signs and mounts it after the offline trial passes and the user approves it. In a fresh session, Flash discovers it without injected extension catalog or snapshot hints and runs it across 843 stations. After lock-scoped revocation, the rejected call returns `EXTENSION_REVOKED` and writes no new outputs.

![Local extension publish, lock-scoped revoke, and post-revoke block in Flash conversations](docs/assets/showcase/extension-creation-loop.webp)

- **Lower Manhattan parcel counts (Pillar 2).** Counts building footprints intersecting each parcel while retaining zero-intersection parcels and explaining the published legend.

![Lower Manhattan building counts by parcel and the Flash explanation](docs/assets/showcase/parcel-map.png)

- **Minjiang watershed atlas (Pillar 5).** Reviews rendered map drafts, adjusts layer order and layout, and exports georeferenced GeoPDF pages for Wenchuan and Dujiangyan.

![Minjiang atlas visual review, terrain previews and georeferenced pages](docs/assets/showcase/watershed-map-review.webp)

- **New York 3D terrain mesh (Pillar 2 & 5).** Opens a verified 23,562-triangle WebGL2 terrain preview with local metre surface picking.

![WebGL2 terrain mesh open next to the Flash conversation](docs/assets/manual/terrain-viewer.png)

<a id="validation"></a>

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

## Safety and runtime limits

- **Sandboxed execution.** Supported jobs execute in disposable, network-isolated Bubblewrap or OCI sandboxes. Provider credentials stay on the host proxy; live model calls send prompts and attached context to the configured provider and can incur charges. [Safety guide](docs/project/SAFETY.md)
- **Four-digest approval.** When recording approval, the host verifies the run revision, execution lease generation, and four digests for the graph, parameters, pinned assets, and resource budget. Approval binds to the active deployment and becomes invalid if its pack revision, bundle version, or release digest changes. A lease generation increment can retain a valid approval, and `preserveApprovalIfSafe` can carry it forward to an eligible workflow revision. [Approval review](docs/gis/operations.md#use-the-workbench-and-review-approvals)
- **Three Ed25519 trust domains.** Publisher releases, developer-test integrated packs, and local extensions use separate pinned keys. A separate instance is recommended for `gis-pack-geoai-dev`. The launcher enforces mutual exclusion with `gis-pack-workbench-all` within a composition and supports switching between them in the same instance. Developer pack verification and startup each require a fresh single-use grant. Developer instances on POSIX hosts use isolated `0700` key directories and `0600` private keys. Append `--check-runtime` to the release signing tool’s `sign` or `test-sign` command to compare archive contents with staged `lib/` copies under `runtime/packages`. GPU training uses approved drivers under a host lease. [Creation Mode](docs/gis/creation-mode.md) · [GeoAI runtime limits](docs/gis/geoai.md#honest-boundaries-and-advanced-tips)
- **Zero-pickle GeoAI evaluation.** Offline CPU scoring evaluates published JSON tabular models or ONNX vision models on frozen holdouts. A completed Sichuan water-change run missed all eight labeled changes (0 F1/IoU); judge operational suitability from independent scores and sample counts. [Offline evaluation](docs/gis/geoai.md#interpret-offline-evaluation)
- **Environment-dependent capabilities.** QGIS Mode B provides headless preview and Processing on a configured host. Mode A streaming additionally requires QGIS, Xvfb, and HTML5-capable Xpra. COLMAP handles matching and sparse reconstruction. Dense point clouds and orthophotos use approved OpenDroneMap recipes. The cloud catalog lists Google Earth Engine as a disabled candidate. OGC verification covers synchronous Processes over loopback HTTPS. WPS remains unverified. [QGIS Mode A requirements](docs/gis/visualization-studio.md#stream-the-optional-mode-a-desktop) · [3D and domain limits](docs/gis/domain-recipes.md#honest-boundaries-and-advanced-tips)

Linux x86_64 has passed end-to-end verification. Windows, macOS, Docker Desktop and Podman Machine integration, and native ARM64 and GPU container builds are `LIMITED` pending real-hardware sign-off. [Platform verification matrix](docs/gis/operations.md#platform-maturity)

<a id="repository-layout"></a>

## Workbench components

Built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). See [GIS services](docs/subsystems/gis.md), [Desktop Launcher](apps/gis-launcher-desktop/README.md), and [Deployment](deploy/README.md).

<a id="license"></a>

## License and notices

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
