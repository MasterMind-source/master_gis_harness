# Master GIS Harness

**An open-source AI agent geospatial engineering workbench: multi-engine spatial orchestration, extensible sandboxed execution, visual batch workflows, and verifiable delivery.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![120 GIS plugins](https://img.shields.io/badge/GIS_plugins-120-21618c)](#plugin-architecture) [![158 GIS tools](https://img.shields.io/badge/GIS_tools-158-21618c)](#plugin-architecture) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

English | [中文](README.zh.md)

[Core capabilities](#overview) · [Architecture & packs](#architecture) · [Quick start](#run) · [Examples](#live-showcase) · [Runtime limits](#validation) · [Repository](#repository-layout) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This software executes spatial tools and local commands. Always work on disposable copies of your data, verify sandbox settings and spending limits before launch, and keep API credentials out of Git and compute containers. Hosted models receive task prompts and incur provider charges.

<a id="overview"></a>

## 1 · Core capabilities

Master GIS Harness is an open-source geospatial engineering workbench built on [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). Its capabilities are organized around five pillars:

### 1.1 · Spatial agent loop, planning and self-extension

- **Spatial context and on-demand tool discovery.** Automatically manages project sessions and authorized workspace metadata, discovering tools on demand across a static catalog of **158 spatial tools** (bounded by active profile and authorization). Users can pick features on 2D maps or static GLB models in the embedded WebGL2 viewer and attach those selections directly to conversation drafts.
- **Spatial pre-checks and verifiable sandboxed execution.** Applicable tools and workflows pre-check CRS, units, and host hardware/memory budgets before launch. Compute paths run in network-isolated disposable sandboxes (`L1_BWRAP` or `L1_OCI`), perform independent readback checks before atomic publication, and issue `gis.receipt.v2` receipts that identify the producing plugin and include deterministic `verifiedFacts`.
- **Self-extensible Creator Mode.** When a new format or operator is not built in, developer-authorized workflows let the AI draft candidate codecs or operators, run static audits and offline sample trials, and—after human approval and host Ed25519 signing—activate snapshots on the next resolution with zero restart.

### 1.2 · Broad spatial formats, domain operators and cartography

- **Multi-format I/O and windowed streaming.** Beyond GeoTIFF, Shapefile, GeoPackage, ENVI, and LAS/LAZ, the local scientific container decodes **NetCDF, HDF5, Zarr** (variable, time, level selection and integer QA decoding), **COG** (bands, overviews, QA and windowed reads), and **GeoParquet** (geometry, attributes, bounds and CRS). Shared windowed streaming I/O enables applicable raster tools to stay within standard workstation memory limits.
- **Full-domain GIS and scientific operators.** Packages **118 locally deployable plugins** spanning vector and raster analysis, topology and projection, terrain and hydrology, multi-modal remote sensing (spectral, change detection, SAR, hyperspectral, LiDAR), geodesy and surveying, photogrammetry, 3D/point clouds, and networks/trajectories. Bundled scientific extension examples (after trial, signing and activation) add Theil–Sen trends, Mann–Kendall tests, single-breakpoint piecewise regression, spatio-temporal pairing (`R`/`Bias`/`RMSE`/`ubRMSE`), area-conservative resampling, ordinary kriging, and tabular spatial attribution.
- **Professional cartography and publication charts.** Supports thematic classification, collision-avoiding and curved labeling, rule-based compliance checks (always reporting `legalStatus: UNKNOWN`), and per-page GeoPDF multi-page Atlases (subject to GDAL capabilities), alongside publication-grade statistical charts (scatter density, time-series, boxplots, error distributions, feature importance and PDP in PNG, SVG and PDF).

### 1.3 · Visual node workflows, multi-dimensional batching and reproducible delivery

- **Visual node workflow canvas.** Provides a ComfyUI-style DAG canvas covering **110 audited workflow contracts** to chain spatial analysis, professional cartography, QGIS processing and signed custom operators end to end, with downstream invalidation on input changes, incremental recomputation reusing verified outputs, and single-node execution/receipt inspection.
- **Table-driven multi-dimensional batch processing.** Accepts CSV or typed manifests with composite keys (such as product × year × region/station) for paired batch runs with checkpoint resume and JSON/CSV summaries. Only explicitly permitted pre-publication business errors may be skipped; system failures or unknown publication states halt scheduling for review.
- **Dual engineering and research delivery.** Exports completed host workflows either as an **engineering delivery ZIP** (data, maps/atlas, charts, QC reports and a manifest linking files to source paths and step receipt digests) or as a lightweight **RO-Crate 1.1 research ZIP** locking the workflow graph, sanitized parameters, receipts, small artifacts, SHA-256 data digests, and recorded image/extension snapshot identities.

### 1.4 · Hardware-adaptive GeoAI training and offline evaluation

- **Spatial vision and tabular modeling.** `gis_geoai_kit` supports buffered spatial splits, tiling, rotated affine back-projection and same-source raster stitching. Four reviewed CUDA drivers cover detection, segmentation, bi-temporal change detection and pixel regression (`pytorch_pixel_regression`). Spatial tabular models also support extension-based feature attribution.
- **Hardware-adaptive planning and VRAM governance.** Probes host CPU, RAM and GPU capabilities (CPU and qualified NVIDIA CUDA executable; ROCm and MPS detectable) to plan adaptive training configurations, and governs GPU access via exclusive UUID leases, VRAM headroom checks and post-exit reconciliation to mitigate OOM and quarantine unverified cleanup.
- **Geographic holdout scoring without pickle.** After model selection, `scoreHoldout` runs tabular JSON models and self-contained raster ONNX graphs on independently labeled test blocks in an offline CPU container. Overlapping tiles contribute each valid source pixel once. Static checks also support named finite `safetensors` weights.

### 1.5 · Embedded QGIS Studio and open-source geospatial ecosystem

- **Embedded PyQGIS live studio.** Mode B embeds an interactive PyQGIS canvas in the right sidebar for trusted local projects (using an isolated private profile without an OS sandbox), supporting vector/raster styling, safe filter expressions, bidirectional attribute-table ↔ map selection, layout fine-tuning, multi-project switching and crash draft recovery. Mode A provides an optional native desktop handover when QGIS, Xvfb, HTML5-capable Xpra and viewer prerequisites are present.
- **Expanded QGIS Processing and hot-plug assets.** Ships **45 built-in QGIS Processing recipes** (including multi-output hydrology), hot-plug `.qml` styles and `.qpt` layout templates bound by approved asset IDs, and signed, statically audited custom Python scripts and `.model3` models running inside network-isolated `L1_OCI` containers with independent readback.
- **Mainstream open-source engines and signed offline packs.** Integrates **GDAL/OGR, GRASS GIS, SAGA GIS, WhiteboxTools, PDAL, Orfeo ToolBox (OTB), COLMAP, OpenDroneMap, RTKLIB and PostGIS** under one sandboxed architecture, distributed as **20 signed balanced offline `.dspack` packs** verified by a trusted Ed25519 public key and per-archive SHA-256 digests.

<a id="architecture"></a>

## 2 · Architecture, catalog and offline packs

The launcher verifies pack signatures, isolates instances, and keeps model credentials strictly on the host. The workbench injects authorized workspace context and activates tools and bundled skills on demand. Compute tools execute against frozen input snapshots inside disposable network-disabled sandboxes, verify outputs on readback, and publish atomically through the host.

<a id="plugin-architecture"></a>

### Plugin catalog

The [plugin catalog](packages/gis/plugin-catalog/README.md) registers **120 canonical GIS plugins, 158 tools, 110 workflow contracts and 27 bundled skills** (up to 10 model-visible skills per profile). It classifies **30 core entries**, **88 on-demand library entries**, and two deferred cloud connectors, `gis-ext-earth-engine` and `gis-ext-ogc-processes`. The default `gis-core` profile starts with zero library plugins mounted. [`lib/index.json`](lib/index.json) is the single official index for the on-demand entries and bundled library assets.

<a id="packs"></a>

### Offline packs

The distribution defines **20 balanced offline `.dspack` packs** plus **5 legacy packs**. Every local plugin has exactly one owner across the balanced foundation, domain and extension packs (including dedicated `gis-pack-qgis` and `gis-pack-cartography-pro` packs), while scenario and full-workbench packs compose those owners without duplication.

### Product guides

- [GIS quick start, onboarding and creation mode](docs/gis/operations.md)
- [Urban vector analysis, spatial statistics and cross-run comparison](docs/gis/vector-analytics.md)
- [Terrain, hydrology, thematic cartography and QGIS Studio](docs/gis/qgis-studio.md)
- [Scientific data, batch aggregation and research reproducibility](docs/gis/workflows.md)
- [Multi-source remote sensing and GeoAI modeling and evaluation](docs/gis/geoai.md)
- [3D point clouds and geodetic surveying](docs/gis/3d-survey.md)

<a id="run"></a>

## 3 · Quick start

### 3.1 · Cross-platform desktop and CLI launcher (GIS Launcher)

The [Tauri v2 desktop launcher](apps/gis-launcher-desktop/README.md) and [CLI core](packages/gis/launcher-core/README.md) share one host engine:

- **Linux (x86_64)**: supports both native `bwrap` (`L1_BWRAP`) and Docker/Podman OCI (`L1_OCI`) execution modes.
- **Windows 10/11 (x64)** uses Edge WebView2, Windows Credential Manager/DPAPI and Docker/Podman Linux OCI containers. Desktop and credential storage are verified on Windows 10. OCI workflow readiness depends on the assigned container runtime and deployment configuration.
- **macOS (arm64/x64)** desktop and Keychain use require verification on the target hardware.

1. Prepare a private launcher directory, `policy.json`, built checkout, signed balanced packs, trusted Ed25519 public key, and OS credential store (see [launcher-core setup](packages/gis/launcher-core/README.md#host-policy)).
2. Create an instance, pick a runtime mode (`native` or `oci`) and domain packs, run `gis-doctor` host checks, and verify signatures.
3. Launch the local workbench on copies of your data. Instances isolate workspaces and `DSH_HOME` while sharing usage accounting in the host WAL ledger.

<a id="run-from-source"></a>

### 3.2 · Run from source (Linux x86_64)

Check [deploy/README.md](deploy/README.md) and [environment specs](scripts/gis-doctor/env-spec.json) for native or OCI runtime provisioning. Core source requirements:

| Scope | Dependencies | Purpose |
|---|---|---|
| Build & host | Node.js ≥ 24.9.0, `pnpm@11.28.5` | Workspace build, CLI and Web host |
| Sandbox isolation | Bubblewrap (`bwrap`), user namespaces, `prlimit`, `libseccomp` (or Docker/Podman for OCI) | Network-disabled task execution and cleanup |
| Spatial core | Python 3.13+, GDAL/OGR bindings, PROJ (`proj.db`), NumPy, Pillow | Raster/vector I/O, CRS transforms and rendering |
| Domain engines | QGIS/PyQGIS, GRASS GIS, PySheds, PDAL, GNU Gama, SciPy, Matplotlib, CJK fonts | Cartography, hydrology, point clouds, adjustment and stats |

```sh
# 1. Install and build workspace
pnpm install --frozen-lockfile
pnpm run build --serial

# 2. Check local environment readiness
node scripts/gis-doctor/cli.mjs --profile all --human

# 3. Launch a source profile on a dedicated workspace copy
mkdir -p "$HOME/gis-work"
export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
pnpm dsh --profile gis-core
```

Choose `gis-core` for core GIS work, `gis-terrain-hydro` for DEM, drainage and flood analysis, `gis-remote-sensing` for spectral and change analysis, or `gis-3d-survey` for 3D meshes and surveying. GeoAI and extension authoring require separate developer authorization. Open the local URL printed by `dsh`, select your workspace, and configure your provider under **Settings → Models**. See the [GIS operations guide](docs/gis/operations.md#activate-domain-tools).

**Example prompts:**
- *Vector (`gis-core`)*: “Check the CRS and units of `entrances.gpkg`. If projected in metres, create 50 m buffers around each entrance, intersect with `flood.gpkg`, and package a mixed delivery ZIP.”
- *Terrain (`gis-terrain-hydro`)*: “Inspect `dem.tif`. Compute slope in degrees and compare connected inundation between 90 m and 95 m water levels.”
- *Authoring (`gis-dev-authoring`)*: “Generate a TypeScript plugin that counts WGS84 points and returns their bounding box, run an isolated trial, and list the review files.”

<a id="live-showcase"></a>

## 4 · Representative live showcase

Below are five representative highlights from real local sessions with `deepseek-flash`. For all **11 tested domains** (22 screenshots covering spatial statistics/IDW, remote sensing lazy activation, GNU Gama geodesy, GRASS desktop engines, NAIP photogrammetry QC, GeoAI RTX 4060 monitoring/back-projection, and Windows 10 OCI end-to-end runs, with prompts and tool chains), see the **[Full 11-Domain Showcase Gallery](docs/showcase.md)**.

### Vector spatial join in Lower Manhattan

Of 230 MTA subway entrances, 19 original points fall inside preliminary flood zones (NYC DOT / NYC Open Data and FEMA preliminary flood maps, screening only).

![Entrance points over flood polygons with linked attribute records](docs/assets/showcase/01-vector-join.png)

### Click-back selection and incremental map restyling

Select the 90–100 m elevation band in the Raleigh workbench, attach it back to the conversation, and highlight its 12,195 cells in magenta while preserving the initial map.

![Raleigh elevation map with the selected elevation band recolored](docs/assets/showcase/02-map-selection.png)

### Bi-level flood swipe comparison

Raising the static water level from 90 m to 95 m on USGS 3DEP terrain expands connected inundation by 62.18 ha (boundary-truncated, vertical datum unconfirmed; screening only).

![Swipe divider comparing two water depth rasters with histogram](docs/assets/showcase/03-flood-swipe.png)

### Sandboxed offline WebGL2 3D terrain picking

Rotate and pick surface coordinates on a USGS 3DEP GLB mesh (50,176 vertices, 99,458 triangles) inside a `connect-src 'none'` offline WebGL2 iframe.

![Terrain mesh in sandboxed WebGL2 viewer with coordinate picking](docs/assets/showcase/05-terrain-webgl2.png)

### Cross-platform desktop launcher and Windows 10 OCI workbench

Inspect host health, compose signed balanced packs, and track shared usage in the Tauri v2 desktop launcher before launching isolated native or OCI instances.

![Desktop launcher showing host diagnostics, usage and pack selection](docs/assets/showcase/08-launcher.png)

> **Explore all 11 domains ([Full Showcase Gallery](docs/showcase.md)):** [01 Vector & DB](docs/showcase.md#domain-01) · [02 Cartography & Click-Back](docs/showcase.md#domain-02) · [03 Raster & Flood](docs/showcase.md#domain-03) · [04 Spatial Stats & IDW](docs/showcase.md#domain-04) · [05 Remote Sensing Lazy Activation](docs/showcase.md#domain-05) · [06 3D WebGL2](docs/showcase.md#domain-06) · [07 Geodesy & GNU Gama](docs/showcase.md#domain-07) · [08 OSS Desktop Engines](docs/showcase.md#domain-08) · [09 Photogrammetry QC](docs/showcase.md#domain-09) · [10 GeoAI Lab & RTX 4060](docs/showcase.md#domain-10) · [11 Linux & Windows 10 Launcher/OCI](docs/showcase.md#domain-11)

<a id="validation"></a>

## 5 · Runtime and output limits

<a id="scorecard"></a>

<a id="verification-status-and-boundaries"></a>

Tool readback verifies artifact bytes, structure and declared checks. Review CRS, units, vertical datum and input coverage before using outputs for decisions. Map compliance reports rule matches and always returns legal status `UNKNOWN`. Static offline GeoAI checks verify model formats, numeric values and available inference paths; prediction quality requires independently labeled geographic holdouts. QGIS Studio Mode B runs inside a private profile on trusted local projects without an OS sandbox, while Mode A native desktop streaming requires optional host display dependencies (QGIS, Xvfb and HTML5-capable Xpra).

<a id="repository-layout"></a>

## 6 · Repository, development, and license

### Repository layout

| Path | Purpose |
|---|---|
| `apps/gis-launcher-desktop/` | Lightweight Tauri v2 desktop launcher shell |
| `packages/gis/launcher-core/` | Headless launcher core, instance manager, signed pack composer and host-only WAL proxy |
| `packages/gis/sandbox-runner/` | Unified cross-platform execution isolation (`L1_BWRAP` / `L1_OCI`), hardware leases and atomic publication |
| `packages/gis/asset-registry/` | Read-only hot-plug asset, dataset profile and engine recipe snapshot registry |
| `packages/gis/qgis-studio/` | Embedded PyQGIS Mode B studio, project lock handover, layout bridge and optional Mode A adapter |
| `packages/gis/geoai-lab/` | GeoAI hardware planner, `gis_geoai_kit` spatial utilities, audited vision/tabular drivers and zero-pickle eval |
| `packages/gis/` | All canonical GIS domain plugins, engine adapters, preview workbench and catalog |
| `packages/bundle/gis-*/` | Compiled source profiles and Cordis patches |
| `skills/`, `packages/skill/skill-gis-bundled/` | Bundled GIS `SKILL.md` playbooks and loader |
| `packages/mcp/` | Policy-controlled QGIS Desktop MCP connector |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Agent runtime, Web/CLI host and workbench UI |
| `deploy/`, `docker/` | Conda, Pixi and OCI CPU/SAGA/GPU/scientific runtime definitions |
| `scripts/gis-*/` | Host diagnostics (`gis-doctor`), pack assembly/signing, table-driven E2E and regressions |
| `docs/showcase.md`, `docs/assets/showcase/` | Complete 11-domain live showcase gallery and curated screenshots |

### Integrate the workbench

Use the [architecture guide](docs/architecture.md) and [GIS service reference](docs/subsystems/gis.md) to integrate the workbench into a Cordis profile. See the [development guide](docs/development.md) for the source environment.

### Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis), and integrates the open-source geospatial software ecosystem.

<a id="license"></a>

### License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
