# Master GIS Harness

**An open-source AI agent geospatial engineering workbench: multi-engine spatial orchestration, cross-platform sandboxed execution, offline review, and verifiable delivery.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![120 GIS plugins](https://img.shields.io/badge/GIS_plugins-120-21618c)](#plugin-architecture) [![118 local plugins](https://img.shields.io/badge/local_plugins-118-21618c)](#packs) [![20 offline packs](https://img.shields.io/badge/offline_packs-20-21618c)](#packs)

English | [中文](README.zh.md)

[Overview](#overview) · [Architecture](#architecture) · [Domain packs](#packs) · [Quick start](#run) · [Examples](#live-showcase) · [Runtime limits](#validation) · [Repository](#repository-layout) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This software executes spatial tools and local commands. Always work on disposable copies of your data, verify sandbox settings and spending limits before launch, and keep API credentials out of Git and compute containers. Hosted models receive task prompts and incur provider charges.

<a id="overview"></a>

## 1 · Product overview

Master GIS Harness is a GIS engineering workbench built on [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). Use the desktop launcher or Web interface to manage workspaces, orchestrate spatial analysis, inspect results and deliver artifacts.

- **Spatial analysis.** Call engines such as GDAL/OGR, PROJ, PyQGIS, GRASS GIS, SAGA GIS, PDAL and local PostGIS through typed tools for vector, raster, remote sensing, hydrology, point cloud, surveying and photogrammetry data.
- **Workflows and cartography.** Review GIS workflows on a node canvas and run them in batches. In QGIS Studio, edit styles, filters and layouts, attach selected features to the conversation and recover unsaved changes from a draft.
- **GeoAI.** Plan experiments using hardware that can run inside the sandbox. Prepare spatial samples and fit tabular models on CPU, or use reviewed GPU drivers to train vision models and inspect their artifacts offline.

<a id="architecture"></a>

## 2 · Architecture and core capabilities

The launcher verifies packs, isolates instances and keeps model credentials on the host. The workbench supplies authorized workspace context and activates tools on demand. Compute tools read frozen inputs in disposable sandboxes and publish after readback. The local scientific container supports multidimensional data and windowed raster processing. Completed workflows can be packaged as engineering ZIPs or research RO-Crates through the Host.

<a id="plugin-architecture"></a>

### Plugin catalog

The [plugin catalog](packages/gis/plugin-catalog/README.md) defines **120 canonical GIS plugins, 158 tools and 110 workflow contracts**. It includes **118 locally deployable plugins** and two deferred cloud connectors, `gis-ext-earth-engine` and `gis-ext-ogc-processes`. Tool availability depends on the selected profile, engine readiness and Session authorization.

<a id="packs"></a>

### Offline packs

The distribution includes **20 balanced offline `.dspack` packs** plus **5 legacy packs**. Each local plugin has exactly one owner in the balanced foundation, domain or extension packs. Scenario and full-workbench packs compose those owners. The launcher verifies Ed25519 signatures against a trusted public key and checks SHA-256 digests.

### Product guides

- [Offline packs, scientific data, delivery and extensions](docs/gis/operations.md)
- [Node workflows and approvals](docs/gis/workflows.md)
- [QGIS Studio and professional cartography](docs/gis/qgis-studio.md)
- [GeoAI hardware planning, training and offline evaluation](docs/gis/geoai.md)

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

Available source profiles: `gis-core` (vector & mapping), `gis-terrain-hydro` (DEM, drainage & flood), `gis-remote-sensing` (spectral & change), `gis-3d-survey` (3D meshes & surveying), and `gis-dev-authoring` (sandboxed plugin/skill/pack authoring with `gis_author_trial`). Open the local URL printed by `dsh`, select your workspace, configure your provider under **Settings → Models**, and start prompting.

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

Tool readback verifies artifact bytes, structure and declared checks. Review CRS, units, vertical datum and input coverage before using outputs for decisions. Map compliance reports rule matches and always returns legal status `UNKNOWN`. Static offline GeoAI checks verify model formats, numeric values and available inference paths. Prediction quality requires independently labeled geographic holdouts.

<a id="repository-layout"></a>

## 6 · Repository, development, and license

### Repository layout

| Path | Purpose |
|---|---|
| `apps/gis-launcher-desktop/` | Lightweight Tauri v2 desktop launcher shell |
| `packages/gis/launcher-core/` | Headless launcher core, instance manager, signed pack composer and host-only WAL proxy |
| `packages/gis/sandbox-runner/` | Unified cross-platform execution isolation (`L1_BWRAP` / `L1_OCI`) and atomic publication |
| `packages/gis/geoai-lab/` | Free-code GeoAI Lab, `gis_geoai_kit` spatial utilities and audited GPU/ONNX integration |
| `packages/gis/` | All canonical GIS domain plugins, engine adapters, preview workbench and catalog |
| `packages/bundle/gis-*/` | Compiled source profiles and Cordis patches |
| `skills/`, `packages/skill/skill-gis-bundled/` | Bundled GIS `SKILL.md` playbooks and loader |
| `packages/mcp/` | Policy-controlled QGIS Desktop MCP connector |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Agent runtime, Web/CLI host and workbench UI |
| `deploy/`, `docker/` | Conda, Pixi and OCI CPU/SAGA/GPU runtime definitions |
| `scripts/gis-*/` | Host diagnostics (`gis-doctor`), pack assembly/signing, table-driven E2E and regressions |
| `docs/showcase.md`, `docs/assets/showcase/` | Complete 11-domain live showcase gallery and curated screenshots |

### Integrate the workbench

Use the [architecture guide](docs/architecture.md) and [GIS service reference](docs/subsystems/gis.md) to integrate the workbench into a Cordis profile. See the [development guide](docs/development.md) for the source environment.

### Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis), and integrates the open-source geospatial software ecosystem.

<a id="license"></a>

### License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
