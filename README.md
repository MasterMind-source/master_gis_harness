# Master GIS Harness

English | [中文](README.zh.md)

[Architecture](#architecture) · [Quick Start](#run) · [Profiles & Packs](#profiles-and-distribution) · [Verification Status](#verification-status-and-boundaries) · [Repository Layout](#repository-layout) · [License](#license)

**Master GIS Harness** is an open-source AI agent workbench for GIS, remote sensing, and surveying built on top of [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) and the [Cordis](https://github.com/cordiverse/cordis) plugin kernel. It adopts a two-layer distribution model—combining atomic plug-and-play packages with domain-scoped `.dspack` v3 bundles inspired by the HDSL / PackForge ecosystem—so spatial tools, lightweight skills, isolated offline previews, and external GIS engines compose cleanly without modifying the upstream `apps/web` shell.

Review the [safety notice](SAFETY.md) before running the project.

## Architecture

Master GIS Harness organizes 108 canonical GIS plugins, 22 lightweight `agentskills`-compatible skills, 5 compiled business profiles, isolated offline Web/3D previews, and policy-gated MCP connectors over a single Cordis runtime:

```mermaid
flowchart TB
  User["User / Agent Session"] --> Host["DSH Host & Cordis Kernel"]
  Host --> Control["Discovery, Context Bridge & Planning"]
  Host --> Skills["22 Lightweight Skills (skills/* + skill-gis-bundled)"]
  Host --> Profiles["5 Compiled Profiles (gis-bundle-manifest)"]
  Host --> MCP["MCP Pre-Registration Policy & C03 Route Mutex"]
  Profiles --> Plugins["108 Canonical GIS Plugins (packages/gis/*)"]
  Plugins --> Workers["Bubblewrap / Isolated Local Workers"]
  Workers --> Engines["GDAL/OGR, QGIS, GRASS, PDAL, GNU Gama, PySheds"]
  MCP --> QGISDesktop["mcp-qgis-desktop (QGIS 3.44 Desktop)"]
  Host --> UI["Zero-Invasion Web UI Extensions (Canvas 2D + Sandboxed 3D GLB)"]
```

### Core Capabilities

- **108 Canonical GIS Plugins**: Full domain coverage across vector/topology/CRS, terrain and hydrology, remote sensing and spectral analysis, 3D/point clouds/photogrammetry, geodetic/engineering surveying, spatiotemporal analytics, external engine adapters (GDAL/OGR, QGIS, GRASS, PDAL, GNU Gama, PySheds), and workbench orchestration (`packages/gis/*`).
- **Lightweight Open Skill System**: 22 static skills following the open `agentskills` directory format (`skills/<name>/SKILL.md`), mounted through a single thin DSH registration shell (`packages/skill/skill-gis-bundled/`) plus user-only explicit diagnostics (`skill-gis-environment-diagnosis`), with strict per-profile allowlists (`<= 10` model-visible skills per profile).
- **Fixed Profiles & `.dspack` v3 Distribution**: Single-source compilation via `gis-bundle-manifest` into 5 profiles (`gis-core`, `gis-terrain-hydro`, `gis-remote-sensing`, `gis-3d-survey`, `gis-dev-authoring`) and 5 `.dspack` v3 business packs (4 domain packs plus `gis-pack-workbench-all`).
- **Offline Spatial Workbench UI (Zero Invasion on `apps/web`)**: Versioned bounded `data-preview` RPC with Canvas 2D projected rendering (verified on UTM `EPSG:26918`), exact FID bidirectional selection, explicit refusal of unknown CRS overlays, multi-layer reprojection with split/swipe comparison, raster band stretch/32-bin histogram/NoData masking, SHA-256 receipt-bound scientific status badges, native `ui-jobs` progress streaming, and sandboxed `3d-web` static GLB previews (`<iframe sandbox="allow-scripts">` with `connect-src 'none'`).
- **MCP Security Policy & Multi-Source Orchestration**: Unified `gis_discover_capabilities` read-only discovery, `agent/pre-step` dynamic context bridging, split Session-level (Path A) and Profile-level (Path B) activation, pre-registration MCP schema/allowlist/drift revocation in `mcp-client`, and C03 task-level mutual exclusion between native `gis-ext-qgis-processing` and `mcp-qgis-desktop`.
- **Environment Diagnostics & Layered Runtimes**: Read-only host probing via [GIS environment doctor](scripts/gis-doctor/README.md) and layered Conda / Pixi / OCI deployment specifications under `deploy/` (`deploy/README.md`, covering CPU layers plus RTX 4060 8 GB CUDA guardrail specs).

<a id="run"></a>

## Quick Start

### Prerequisites

- **Primary verified platform**: Linux (`x86_64`) with `Node.js >= 24.9.0`, `pnpm@11.28.5`, `Bubblewrap` (`bwrap`), and `jq`.
- **System GIS engines** (reference Linux deployment): Python 3 with GDAL/OGR and PROJ (`proj.db`), NumPy, SciPy, Matplotlib, Pillow, QGIS (`qgis_process`), GRASS GIS, PDAL, GNU Gama, and PySheds 0.5 for watershed hydrology.

<a id="run-from-source"></a>

### Build and Launch from Source

```sh
pnpm install --frozen-lockfile
pnpm run build
```

Run a read-only environment check before starting a GIS profile:

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

Start the Web workbench with a compiled GIS profile (opens `http://127.0.0.1:3080` locally; pass `--no-open` on headless or SSH hosts):

```sh
pnpm dsh --profile gis-core web
```

Available built-in GIS profiles: `gis-core`, `gis-terrain-hydro`, `gis-remote-sensing`, `gis-3d-survey`, and `gis-dev-authoring`. See the [Web UI guide](docs/user/guide/index.md) for workspace setup and provider configuration.

### Regression & Verification Entrypoints

- **Business regressions (NYC flood screening + Raleigh terrain/hydrology/cartography)**: See [GIS business regressions](scripts/gis-regression/README.md) (`scripts/gis-regression/run-all.sh`).
- **M6 offline GPU boundary, cross-platform matrix & R05 scientific benchmarks**:

```sh
node scripts/gis-m6/verify-gpu-backends.mjs
node scripts/gis-m6/audit-platform-matrix.mjs
node scripts/gis-m6/run-r05-benchmarks.mjs
```

## Profiles and Distribution

| Profile | Focus | Compiled Bundle | Model-Visible Skills |
|---|---|---|---|
| `gis-core` | Vector, CRS, topology, preview, map delivery | `packages/bundle/gis-core` | 8 |
| `gis-terrain-hydro` | DEM derivatives, watershed, D05 hydrology | `packages/bundle/gis-terrain-hydro` | 8 |
| `gis-remote-sensing` | Multispectral, NDVI, classification, change | `packages/bundle/gis-remote-sensing` | 10 |
| `gis-3d-survey` | Point cloud (PDAL), 3D GLB, surveying | `packages/bundle/gis-3d-survey` | 7 |
| `gis-dev-authoring` | Plugin, skill, MCP, and `.dspack` authoring | `packages/bundle/gis-dev-authoring` | 6 |

- **Three-matrix compatibility accounting**: Verified independently across (1) Stock upstream DSH atomic allowlist (3 pure-host packages), (2) Pinned GIS fork `.dspack` v3 packs (all 5 packs verified offline in empty `DSH_HOME` under `bwrap --unshare-net`), and (3) `.dspack` v3 / `manifest v5` protocol round-trip and relocation (external HDSL / PackForge CLI remains optional).
- **Layered runtimes**: Declarative Conda, Pixi, and OCI Dockerfiles live in `deploy/` (`gis-runtime-core`, `gis-runtime-rs`, `gis-runtime-3d-cpu`, and guardrail-gated `gis-runtime-3d-gpu`).

## Verification Status and Boundaries

Master GIS Harness enforces strict, honest accounting separating engineering builds, offline contracts, real-host business runs, and scientific accuracy benchmarks.

| Area | Status | Scope & Explicit Boundaries |
|---|---|---|
| **Offline Frozen Install & Build** | Verified (`PASS`) | `pnpm install --frozen-lockfile --offline` and 10/10 build gates verified on Linux. |
| **108 Canonical Plugins & E1–E5 Workflows** | Verified (`PASS`) | NYC flood screening, Raleigh 20/20 hydrology/cartography, Sentinel-2 NDVI, 3D CPU→GLB, real QGIS 3.44.12 E5 + C03 mutual exclusion, and Playwright Web/3D E2E. |
| **22 Lightweight Skills & 5 `.dspack` v3 Packs** | Verified (`PASS`) | L1 static checks 22/22, L2 real DSH offline load, User-only refusal, and `bwrap --unshare-net` offline empty-cache reinstall verified; live LLM L3 blind-eval depends on an external model provider. |
| **D01–D07 Cross-Plugin Data Contracts** | Verified with Honest Accounting | 51/51 standalone contracts pass; local runtime: D01/D04/D05/D06 `PASS`, D03 `PASS_WITH_CALLER_JOIN`, D02/D07 `PARTIAL` (offline PyCOLMAP/NumPy 2.4.6/PySAL wheels absent; external binaries fail closed cleanly). |
| **R05 Scientific Accuracy Benchmarks** | Partial Scope Verified (`PARTIAL_SCOPE_PASS`) | Independent of engineering PASS; verified on registration, Sentinel-2 L2A decoding & NDVI (atmospheric retrieval not certified), D8 hydrology (Raleigh crop & analytical plane), RINEX 3.04/2.11 header/timing (`ext-rtklib` absent), and PDAL 2.9.3 SMRF synthetic LAS ground filtering. |
| **Cloud Connectors (`earth-engine`, `ogc-processes`)** | Deferred (`DEFERRED_BY_USER`) | Offline contracts and local host packaging verified; live cloud account integration is currently deferred. |
| **Heavy GPU Backends (COLMAP, ODM, RS GeoAI)** | Guardrails & Refusal Verified (`BACKEND_ARTIFACT_ABSENT`) | RTX 4060 (8 GB CUDA) hardware probe, 8 GB VRAM guardrails (`deploy/`), 9/9 plugin refusal/cleanup checks (0 leaks), and 4/4 RS CPU paths verified; full GPU runtime release requires supplying admitted offline CUDA wheelhouses/OCI rootfs and running on-device OOM/numerical checks. |
| **Cross-Platform Matrix (108 Plugins)** | Linux Verified / Non-Linux `STATIC_AUDIT_ONLY` | Static source audit across all 108 canonical plugins: Linux **106 native / 2 remote-only / 0 reject**; macOS and Windows **12 native / 96 Linux-container-or-remote-only / 0 reject** (`STATIC_AUDIT_ONLY`, not executed on macOS/Windows hosts). |
| **HDSL / PackForge External CLI** | Optional (`PENDING_HOST_TOOL`) | `.dspack` v3 / `manifest v5` protocol round-trip and relocation verified locally; full GIS fork workbench launches via `pnpm dsh --profile <name>` or container. |
| **Scientific Claims Boundary** | Receipt-Bound | Automated outputs carry explicit receipt hashes and scientific status badges (`UNKNOWN` when evidence is absent); high-stakes engineering, surveying, or remote-sensing retrieval still requires field control and expert review. |

## Repository Layout

| Path | Purpose |
|---|---|
| `packages/gis/` | 108 canonical GIS domain & workbench plugins (plus shared runtime helpers) |
| `packages/bundle/gis-*` | 5 compiled GIS workbench profiles (`gis-core`, `gis-terrain-hydro`, `gis-remote-sensing`, `gis-3d-survey`, `gis-dev-authoring`) |
| `packages/mcp/` | `mcp-client` pre-registration policy hook and `mcp-qgis-desktop` connector |
| `packages/skill/skill-gis-bundled/` | Single thin DSH registration shell for the 22 open-format skills |
| `skills/` | 22 lightweight `agentskills`-compatible `SKILL.md` directories |
| `deploy/` | Layered Conda, Pixi, and OCI Dockerfiles (CPU and RTX 4060 8 GB GPU specs) |
| `scripts/gis-*` | Environment doctor (`gis-doctor`), business regressions (`gis-regression`), data contracts, pack verification, and M6 GPU/matrix/R05 runners |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Upstream DeepSeek Harness core runtime, host, Web, CLI, and Desktop layers |

## Development

Start with the [development guide](docs/development.md), [architecture documentation](docs/architecture.md), and [CONTRIBUTING.md](CONTRIBUTING.md). For coding agents working inside this repository, follow [AGENTS.md](AGENTS.md).

## Acknowledgements

Master GIS Harness is built on [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) (pinned upstream baseline `dsh-v0.2.2-rc.1`, commit `66491b05e3`) and [Cordis](https://github.com/cordiverse/cordis). We gratefully acknowledge the upstream DeepSeek AI team and the open-source geospatial communities behind GDAL/OGR, PROJ, QGIS, GRASS GIS, PDAL, GNU Gama, and PySheds.

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
