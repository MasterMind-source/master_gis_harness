# Master GIS Harness

**An open-source AI agent geospatial engineering workbench: multi-engine spatial orchestration, cross-platform sandboxed execution, offline review, and verifiable delivery.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![109 GIS plugins](https://img.shields.io/badge/GIS_plugins-109-21618c)](#plugin-architecture) [![107 local verified](https://img.shields.io/badge/local_plugins-107-21618c)](#packs) [![18 offline packs](https://img.shields.io/badge/offline_packs-18-21618c)](#packs)

English | [中文](README.zh.md)

[Overview](#overview) · [Architecture](#architecture) · [Domain packs](#packs) · [Quick start](#run) · [Showcase](#live-showcase) · [Benchmarks & limits](#validation) · [Repository](#repository-layout) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This software executes spatial tools and local commands. Always work on disposable copies of your data, verify sandbox settings and spending limits before launch, and keep API credentials out of Git and compute containers. Hosted models receive task prompts and incur provider charges.

<a id="overview"></a>

## 1 · Product overview

Master GIS Harness is a GIS-first geospatial engineering workbench built on [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). Non-GIS browser, office, LSP, SSH, and generic preset modules are removed so the host focuses entirely on spatial workflows.

1. **Multi-engine spatial execution.** Native adapters unify GDAL/OGR, PROJ, QGIS/PyQGIS, GRASS GIS, SAGA GIS, WhiteboxTools, Orfeo ToolBox, PDAL, PySheds, GNU Gama, RTKLIB, COLMAP, OpenDroneMap, and local PostGIS behind typed tool contracts.
2. **Agent orchestration with lower token overhead.** Workspace context pre-injection, two-level lazy tool activation, composite spatial operators, and deterministic `gis.receipt.v2` fact cards let the agent plan multi-step analyses with fewer round trips and zero arithmetic drift on verified fields.
3. **Cross-platform isolation and verifiable delivery.** A shared sandbox runner isolates computation via native Linux `bwrap` or network-disabled OCI containers (`--network=none`) using immutable input snapshots and atomic output publication. Every output is tied to its producing call and SHA-256 digest for offline inspection and mixed-bundle ZIP export.
4. **Desktop & CLI launcher.** A lightweight Tauri v2 desktop shell and headless CLI core manage isolated instances, verify Ed25519-signed domain packs, run host diagnostics (`gis-doctor`), and enforce host-only credential isolation and shared usage accounting.

<a id="architecture"></a>

## 2 · Architecture and core capabilities

### 2.1 · Five-layer GIS-first architecture

```mermaid
flowchart TD
  A["1 · Desktop / CLI Launcher & Host Proxy"] -->|Isolated instance| B["2 · Agent Loop, Context Bridge & Lazy Activation"]
  B -->|Admitted tools| C["3 · 109 Canonical GIS Plugins & Engine Adapters"]
  C -->|Typed call| D["4 · Unified Sandbox Runner (bwrap / OCI) & Receipts v2"]
  D -->|Verified artifacts & hashes| E["5 · Offline 2D / 3D / Training Workbench & ZIP Delivery"]
  E -.->|Click-back selection| B
```

| Layer | Responsibility |
|---|---|
| 1 · Launcher & host proxy | Manages isolated instances, verifies signed `.dspack` compositions, runs `gis-doctor`, keeps provider keys on the host, and tracks shared usage in a host-exclusive SQLite WAL ledger. |
| 2 · Orchestration & skills | Pre-injects bounded workspace metadata (authorized files, CRS, extents, active packs) and activates deferred domain tools on demand via `gis_set_active_tools` guided by bundled GIS `SKILL.md` playbooks. |
| 3 · Plugins & engine adapters | [Catalog](packages/gis/plugin-catalog/) defines **109 canonical plugins and 124 tool definitions** (107 local plugins + 2 deferred cloud connectors). Adapters map typed parameters to native engines and structured error codes. |
| 4 · Isolation & verifiable receipts | [Sandbox runner](packages/gis/sandbox-runner/) enforces Linux `bwrap` or network-disabled OCI isolation, immutable input snapshots, fail-closed CRS/unit checks, and deterministic `gis.receipt.v2` (`verifiedFacts` + SHA-256). |
| 5 · Offline workbench & delivery | [Data preview](packages/gis/data-preview/) renders 2D vector/raster layers, raster Swipe comparisons, sandboxed WebGL2 3D meshes, attribute tables, and training curves, with click-back selection and hash-verified mixed ZIP export. |

In the Web file tree, Shapefile companions group together automatically, GeoPackage layers expand on demand, and general shell/PTC dispatch stays disabled in business packs.

<a id="plugin-architecture"></a>

### 2.2 · Plugin catalog and domain coverage

All **107 local plugins** are organized into a shared foundation, **7 balanced core domains**, and **3 specialist extensions** (Earth Engine and OGC Processes remain deferred cloud entries):

| Group | Covered capabilities and engines | Local plugins |
|---|---|---:|
| **Shared foundation** | Workspace discovery/paging, metadata index, preview, artifact lineage and SHA-256 digests, mixed ZIP delivery, session continuity, job management, catalog/activation, context/planning/discovery, CRS/IO conversion, schema cleaning, GDAL/OGR | 17 |
| **Core 1 · Vector & local DB** | Geometry operations, overlay, spatial join, topology validation, table-to-map ingest, local GeoPackage/SQLite and local PostGIS (isolated Unix socket) | 6 |
| **Core 2 · Cartography & layout** | Thematic map production, symbol/asset lookup, layout compliance checks, statistical mapping, multi-sheet atlas and offline single-file HTML map export | 4 |
| **Core 3 · Raster, terrain & hydrology** | Raster I/O, algebra, classification, grids, band/zonal statistics, terrain derivatives/profiles/visibility, multi-criteria suitability (MCDA), static flood screening, flow direction and watersheds (GDAL, GRASS, PySheds) | 11 |
| **Core 4 · Spatial stats, spacetime & network** | Interpolation (IDW), spatial autocorrelation/hotspots (`esda`/`libpysal`), OLS regression (`statsmodels`), temporal queries, NetCDF time cubes (`xarray`), trajectories, and network routing/accessibility (NetworkX, PyQGIS) | 9 |
| **Core 5 · Remote sensing** | Radiometry, geometry, quality masks, spectral/spatial features, classification, detection, segmentation, bi-temporal change, time series, hyperspectral, LiDAR, SAR, thermal, plus **15 thematic application modules** activated lazily on demand | 30 |
| **Core 6 · 3D & point clouds** | LAS/LAZ I/O, filtering, surface/DSM generation (PDAL), 3D geometry analysis (SFCGAL), GLB conversion (Assimp), mesh cleanup, scenes, 3D Tiles, digital twin state projection, and sandboxed WebGL2 viewer | 11 |
| **Core 7 · Geodesy & surveying** | Geodetic reference grids (GEOID18), GNSS observation parsing (GeoRinex), control network adjustment (GNU Gama), engineering survey calculations, and RTKLIB positioning | 5 |
| **Ext 1 · Open-source desktop engines** | Direct adapters for QGIS Processing, GRASS GIS, SAGA GIS (dedicated Debian OCI layer), WhiteboxTools, and Orfeo ToolBox | 5 |
| **Ext 2 · Photogrammetry** | Camera EXIF inspection, photo quality checks, tie-point solving, MVS preparation, orthophoto mosaicking, COLMAP and OpenDroneMap adapters | 7 |
| **Ext 3 · GeoAI Lab & plugin authoring** | Free-code [GeoAI Lab](packages/gis/geoai-lab/README.md) (`gis_geoai_kit` spatial block splitting, rotated affine tiling/back-projection, bounded training monitor) and sandboxed plugin creation (`gis_author_trial`) | 2 |

### 2.3 · Orchestration, deterministic facts, and interactive workflows

- **Pre-injected context & two-level activation.** Before the first turn, the [context bridge](packages/preset/gis-context-bridge/) supplies authorized workspace summaries (files, CRS, extents, active packs). Within large domains such as the 15 remote sensing themes, `gis_set_active_tools` dynamically loads only the requested tools and revokes them when cleared.
- **Deterministic delivery cards (`gis.receipt.v2`).** Tools compute key metrics (areas, counts, extents, residuals, closure errors) deterministically after reading back written files and emit them in `verifiedFacts`. The workbench renders verified cards directly so model summaries do not drift on arithmetic.
- **Click-back editing & 3D security.** Selecting a feature in the right pane mints a single-use nonce bound to caller, session, workspace revision, file SHA-256, selection, and CRS, attaching it to the next prompt for incremental restyling. WebGL2 3D viewers run in `sandbox="allow-scripts"` iframes with `connect-src 'none'` and challenge-verified picking.
- **Batch processing & session continuity.** Verified sessions freeze into `workflow.v1.json` and execute in a single-lease SQLite WAL queue that continues after closing the browser. A bounded exception supervisor sends only error codes, numbers, and opaque IDs (at most 1 call per item, 5 per batch) and quarantines inputs missing a CRS.
- **Free GeoAI Lab & bounded training monitor.** [`gis-geoai-lab`](packages/gis/geoai-lab/README.md) runs per-invocation approved Python scripts offline on CPU with `gis_geoai_kit` (geographic block splitting before tiling, rotated affine back-projection, polygon IoU NMS). On an RTX 4060, only audited trainers access the isolated GPU worker under `APPROVED_TRAINER_SOFT_BUDGET` (allocator limits + external NVML monitoring + cgroup RAM/swap limits; no hardware MIG partition). Independent CPU workers evaluate held-out test sets using only static ONNX graphs or pure-tensor `safetensors` weights—refusing `pickle` or arbitrary code. The [training monitor](packages/schedule/schedule/README.md) handles hard faults deterministically first and caps read-only AI advice at 5 calls per task.

<a id="packs"></a>

### 2.4 · Offline packs and signed distribution

The [balanced pack catalog](packages/gis/bundle-manifest/packs/) compiles **18 offline `.dspack` archives** (format v3, manifest v5, `gis-composition`):

- **11 disjoint plugin packs**: 1 shared foundation + 7 core domain packs + 3 specialist extensions, covering all **107 local plugins** with zero overlap.
- **1 flagship meta-pack** (`gis-pack-workbench-all`): composes all core domains while explicitly excluding `gis-pack-geoai-dev` (free-code execution always requires explicit selection and fresh authorization).
- **6 scenario micro-presets**: focused combinations for parcel mapping, watershed/flood screening, change detection, accessibility analysis, surveying/modeling, and photogrammetry.

The launcher verifies Ed25519 signatures on the SHA-256 pack index against an independently trusted public key before composing an instance. Standalone [task manifests](scripts/gis-pack/tasks/) (`node scripts/gis-pack/tasks.mjs`) describe repeatable multi-step workflows on top of installed profiles.

Runtime validation spans 80 plugins exercised along their primary algorithm/service paths, 26 plugins exercised along their bounded adapter/preparation/check contracts, and GeoAI Lab evaluated separately below. Validation grades describe exercised operational scope; scientific accuracy always depends on the input data and task.

<a id="run"></a>

## 3 · Quick start

### 3.1 · Cross-platform desktop and CLI launcher (GIS Launcher)

The [Tauri v2 desktop launcher](apps/gis-launcher-desktop/README.md) and [CLI core](packages/gis/launcher-core/README.md) share one host engine:

- **Linux (x86_64)**: supports both native `bwrap` (`L1_BWRAP`) and Docker/Podman OCI (`L1_OCI`) execution modes.
- **Windows 10/11 (x64)**: runs with Edge WebView2, Windows Credential Manager/DPAPI storage, and Docker/Podman OCI Linux containers. (The desktop shell and credential store are verified on Windows 10; the end-to-end OCI workflow ran on an adapted deployment, and a fresh run on the unmodified release bundle remains recommended before broad distribution.)
- **macOS (arm64/x64)**: cross-compilation checks and unit tests pass; native macOS desktop and Keychain execution have not yet been verified on hardware.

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

## 4 · Live workbench showcase

All screenshots below come from real sessions with `deepseek-flash` and local spatial datasets. Open any image at full resolution. A preview badge marked `UNKNOWN` indicates an asset without a bound scientific receipt.

### Vector spatial join in Lower Manhattan

Of 230 MTA subway entrances, 19 original points fall inside preliminary flood zones (compare with the 50 m buffered Windows example below). Screening example using NYC DOT / NYC Open Data and FEMA preliminary flood maps.

![Entrance points over flood polygons with linked attribute records](docs/assets/showcase/01-vector-join.png)

### Click-back selection and incremental map restyling

Select the 90–100 m elevation band in the Raleigh workbench, attach it back to the conversation, and highlight its 12,195 cells in magenta while preserving the original map.

![Raleigh elevation map with the selected elevation band recolored](docs/assets/showcase/02-map-selection.png)

### Bi-level flood swipe comparison

Raising the static water level from 90 m to 95 m on USGS 3DEP terrain expands connected inundation by 62.18 ha. Both extents reach the grid boundary and vertical datum is unconfirmed (screening only).

![Swipe divider comparing two water depth rasters with histogram](docs/assets/showcase/03-flood-swipe.png)

<details>
<summary>Expand remote sensing, 3D WebGL2, GeoAI monitoring, launcher and Windows 10 examples</summary>

### Lazy activation for vegetation screening

Activating the thematic vegetation tool on demand identifies 41,956 of 65,534 valid Landsat 8 pixels with NDVI ≥ 0.5 as vegetation candidates.

![Vegetation mask compared with the source NDVI raster](docs/assets/showcase/04-vegetation-mask.png)

### Sandboxed offline WebGL2 3D terrain picking

Rotate the offline WebGL2 viewer and pick surface coordinates on a USGS 3DEP GLB mesh (50,176 vertices, 99,458 triangles) under `connect-src 'none'`.

![Terrain mesh in sandboxed WebGL2 viewer with coordinate picking](docs/assets/showcase/05-terrain-webgl2.png)

### Bounded training monitor on RTX 4060

Tracks 40 training epochs with 4 read-only AI consultations; epoch 21 achieved the highest tile validation score.

![Training loss, validation score curves and bounded AI advice](docs/assets/showcase/06-training-monitor.png)

### Geographic back-projection of building detections

Compare dashed yellow predictions against cyan reference footprints on the held-out Rigaud scene at native scale. Imagery and labels from [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings) (2026, Apache-2.0).

![Building detections projected back onto four satellite image regions](docs/assets/showcase/07-building-footprints.png)

### Desktop launcher instance and pack management

Inspect host health, compose balanced domain packs, and track shared usage before launching an isolated workbench instance.

![Desktop launcher showing host diagnostics, usage and pack selection](docs/assets/showcase/08-launcher.png)

### Buffered flood overlay on Windows 10

Running in an adapted Windows 10 OCI deployment, 50 m buffers around 43 of 230 entrances intersect flood zones across 56 matching pairs.

![Windows 10 workbench showing buffered entrances, flood polygons and attribute table](docs/assets/showcase/09-windows-workbench.png)

</details>

<a id="validation"></a>

## 5 · Measured performance, accuracy, and boundaries

<a id="scorecard"></a>

### Workflow efficiency comparison (5 matched tasks)

Using identical inputs and `deepseek-flash` across entrance buffering, two-date water indices, terrain derivatives, map delivery, and 3D picking (one fresh process per task and mode, both receiving pre-injected workspace context):

| Total across five tasks | Step-by-step guided | Goal-based optimized | Change |
|---|---:|---:|---:|
| Elapsed time (startup through shutdown) | 590.463 s | 299.474 s | **−49.3%** |
| Total tokens (input + output, incl. cache) | 1,304,329 | 342,315 | **−73.8%** |
| API requests (incl. in-session retries) | 59 | 25 | **−57.6%** |
| Summary fields deviating from verified outputs | 2 of 15 | 0 of 15 | **0 errors** |

Across seven goal-based tasks (adding vector cleanup and static flood screening), **0 of 21** checked summary fields deviated from physical readback (10 sourced directly from native `verifiedFacts`; free-form model prose still requires independent checking). In isolated controls, two-level lazy activation reduced first-turn prompt input on an urban raster from 10,075 to 6,873 tokens (−31.8%), while a composite suitability operator cut compute time from 1,071 to 459 ms (though extra inspections raised total turn elapsed time by 2.9%).

<a id="verification-status-and-boundaries"></a>

### Geometric precision vs. cross-region GeoAI detection limits

- **Coordinate back-projection precision**: Under rotation and asymmetric padding, maximum affine round-trip error is **1.54 × 10⁻¹⁰ px**; across 292 points on source imagery, back-projection matches the GDAL inverse within **1.07 × 10⁻⁹ px**.
- **Cross-region detection boundary**: A single-scene YOLO11n model trained on Tangshan urban imagery and validated on Cairo (`mAP@0.50 = 0.5622` at confidence 0.35) dropped to **`mAP@0.50 = 0.0138`** on the held-out wooded suburban Rigaud scene (4 of 122 buildings matched, 16 false positives, 118 misses; P95 center error 16.09 px across the 4 matches). Geometric arithmetic precision does not substitute for multi-region training coverage; do not use single-scene weights for operational mapping.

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
| `docs/assets/showcase/` | Curated workbench, launcher and GeoAI showcase screenshots |

### Development and contributing

Start with the [development guide](docs/development.md), [architecture](docs/architecture.md), and [contributing guide](CONTRIBUTING.md). Keep English and Chinese documentation in sync (`pnpm run verify-translation-pairing`), follow [repository instructions](AGENTS.md), and run the [workflow regressions](scripts/gis-regression/README.md) before submitting changes. When reporting GIS issues, include the profile/packs, engine versions, CRS, units, a small shareable sample, and expected results with secrets and private paths removed.

### Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis), and integrates the open-source geospatial software ecosystem.

<a id="license"></a>

### License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
