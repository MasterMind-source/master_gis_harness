# Master GIS Harness

English | [中文](README.zh.md)

[Live Showcase](#live-showcase) · [Choose a Profile](#choose-a-profile) · [Quick Start](#run) · [Why This Architecture](#why-this-architecture) · [Verification & Boundaries](#verification-status-and-boundaries) · [Repository Layout](#repository-layout) · [License](#license)

**Master GIS Harness** is an open-source AI agent workbench for GIS, remote sensing, and surveying built on [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) and the [Cordis](https://github.com/cordiverse/cordis) plugin kernel. Instead of dumping dozens of geospatial scripts into a brittle prompt, it combines **108 canonical GIS plugins**, **22 lightweight skills**, **5 task-focused profiles / `.dspack` v3 packs**, and a **zero-invasion offline 2D + 3D spatial workbench** with receipt-bound scientific guardrails.

- **108 Canonical GIS Plugins**: Native local tools and engine adapters spanning GDAL/OGR, PROJ, QGIS, GRASS GIS, PDAL, GNU Gama, and PySheds (`packages/gis/*`).
- **22 Lightweight Skills**: Open `agentskills`-compatible `SKILL.md` playbooks mounted per profile (`<= 10` model-visible skills per profile) so agents follow real geospatial workflows without context bloat.
- **5 Compiled Profiles & `.dspack` v3 Packs**: Switch seamlessly between atomic plug-and-play packages and offline-reinstallable domain bundles (`gis-core`, `gis-terrain-hydro`, `gis-remote-sensing`, `gis-3d-survey`, `gis-dev-authoring`).
- **Offline 2D + 3D Spatial Workbench**: Projected Canvas 2D map viewing (`EPSG:26918`), exact FID bidirectional selection, raster band stretch/32-bin histogram/Swipe comparison, SHA-256 scientific receipt badges, and zero-egress sandboxed 3D GLB inspection.

![Master GIS Harness live workbench showing DeepSeek-Flash NYC floodplain screening results alongside an offline EPSG:26918 Canvas 2D map, highlighted Feature #34, and multi-layer controls](docs/assets/showcase/00-workbench-hero.png)

*Live capture (`deepseek-flash` on `gis-core`): real NYC MTA subway entrance & PFIRM floodplain analysis in `EPSG:26918`, displaying quantitative impact counts (`106 / 134 / 164` entrances across `2,120` total) alongside the offline Canvas 2D map, highlighted `Feature #34` (`W 8 St-NY Aquarium`), and layer stack.*

Review the [safety notice](SAFETY.md) before running the project.

<a id="live-showcase"></a>

## Live Showcase

Every screenshot below was captured in Headless Chromium directly against a live local `dsh --profile <profile> --no-open` workbench driven by the real **`deepseek-flash`** model (`api.deepseek.com`) on real public geospatial datasets (NYC MTA + PFIRM, USGS 3DEP Raleigh, Falls Lake Sentinel-2 L2A). No model responses, tool results, or preview canvases were mocked. Because the provider's wire tool-name grammar rejects dots in tool IDs, live testing used a reversible wire-name adapter at the API boundary while DSH dispatched the unmodified registered GIS plugins.

### 1. Urban Flood Screening & Exact FID Inspection (`gis-core`)

![Live gis-core workbench showing NYC floodplain GeoPackage deliverables on the left and decoupled Attribute Table with exact FID #34 highlight and multi-layer legend on the right](docs/assets/showcase/01-nyc-flood-core.png)

- **User Task**: Inspect CRS of NYC MTA subway entrances and PFIRM flood zones, align both to `EPSG:26918`, compute 25 m and 50 m buffers, quantify affected entrances and station complexes, and interactively locate an impacted feature in the workbench.
- **Agent Toolchain**: `gis-core` profile (`gis_discover_capabilities`, `skill`, `vector.reproject`, `vector.buffer`, `spatial.relate`, `vector.overlay.intersection`, `gis.provenance.query`) running multi-batch vector pipelines in `EPSG:26918` (full PFIRM polygons were repaired and projected during input staging to stay within the native 4 MB WKB per-call guardrail).
- **Live Result & Readback**: Independent GeoPackage readback verified **106 / 134 / 164** affected entrances across **30 / 36 / 50** station complexes (direct / 25 m / 50 m cumulative out of 2,120 entrances); the workbench loaded the projected map (see Hero above) and decoupled Attribute Table with exact `FID #34` (`W 8 St-NY Aquarium`, `a_sha256` bound) highlighted and centered.

### 2. Terrain Derivatives, Hydrologic Inundation & Map Delivery (`gis-terrain-hydro`)

![Live gis-terrain-hydro workbench showing Raleigh 3DEP DEM numeric summary on the left and rendered slope GeoTIFF with Percentile 2-98 stretch and 32-bin histogram on the right](docs/assets/showcase/02-raleigh-terrain-hydro.png)

- **User Task**: Derive slope and aspect from a Raleigh USGS 3DEP DEM (`224 × 224`, `EPSG:26918`), run hydrologic inundation and PySheds 0.5 watershed analysis, produce packaged thematic maps via `map.produce`, and preview the derived terrain surface.
- **Agent Toolchain**: `gis-terrain-hydro` profile (`terrain.derive`, `hydro.flood_scenario`, `hydro.terrainflow`, `hydro.watershed`, `raster.band_statistics`, `map.create_style`, `map.produce`, `map.compliance_check`, `gis.delivery.export`).
- **Live Result & Readback**: Derived slope (`0.0065°–28.8416°`, mean `4.4397°` over 49,284 valid cells) and aspect; mapped GRASS static-level inundation at 90 m (**2.2305 km²**) and 95 m (**2.8523 km²**, max depth `23.247 m`); delineated an **82,200 m²** (822-cell) watershed via PySheds 0.5 on a `48 × 48` local subwindow after full-tile D8 honestly reported `UNRESOLVED_FLOW`; exported themed PNG/ZIP deliverables and rendered `raleigh_slope.tif` with its full 32-bin histogram.

### 3. Dual-Temporal Sentinel-2 NDVI Change & Swipe Studio (`gis-remote-sensing`)

![Live gis-remote-sensing workbench showing Sentinel-2 seasonal NDVI change statistics on the left and dual-temporal Swipe divider with 32-bin histogram on the right](docs/assets/showcase/03-sentinel2-ndvi-swipe.png)

- **User Task**: Read T1 (`2024-02-19`, leaf-off) and T2 (`2024-08-27`, peak-leaf) Sentinel-2 L2A bands over Falls Lake, apply `scale=0.0001, offset=0` radiometric scaling with `SCL` masking, compute native NDVI and seasonal change, and compare both dates interactively with Swipe.
- **Agent Toolchain**: `gis-remote-sensing` profile (`raster.inspect`, `raster.spectral_index`, `raster.change_detect`, `raster.band_statistics`, `gis.provenance.query`, `gis_ext_gdal_ogr.run`), requiring hash-verified approval of native NDVI outputs before running change detection.
- **Live Result & Readback**: Across **65,529** common valid pixels (7 excluded), mean seasonal ΔNDVI was **`+0.17378`** with **49,058** green-up pixels (`>= +0.05`), **10,600** stable, and **5,871** decreases; Raster Studio displayed the live T1/T2 **Swipe** split divider alongside the full 32-bin histogram. *(Honest calibration note: local upstream STAC metadata specifies baseline offset `-0.1`, so these figures reflect the requested zero-offset sensitivity run.)*

### 4. 3D Terrain Meshing & Offline Sandboxed Viewer (`gis-3d-survey`)

![Live gis-3d-survey workbench showing DEM-to-GLB geolocation receipt and triangle counts on the left and verified zero-egress 3D WebGL terrain sandbox on the right](docs/assets/showcase/04-3dep-3d-sandbox.png)

- **User Task**: Convert the Raleigh 3DEP DEM into a `<= 4 MiB` static GLB with a local metric geolocation receipt, generate an offline `3d-web` viewer scene, and display the terrain mesh inside the isolated 3D sandbox.
- **Agent Toolchain**: `gis-3d-survey` profile (`three_d.convert_surface`, `three_d.web.prepare_viewer`, `gis.provenance.query`), authorizing the exact GLB SHA-256 before loading the viewer bundle.
- **Live Result & Readback**: Built a **1.71 MiB** (`1,796,172` bytes) static GLB containing **50,176** vertices and **99,458** triangles anchored to `LOCAL:raleigh` (`EPSG:26918` origin `167365, 3964795, 71.752632 m`); the right-hand `<iframe sandbox="allow-scripts">` (`connect-src 'none'`) displayed **`Receipt VERIFIED`** and rendered the interactive WebGL2 terrain mesh completely offline.

<a id="choose-a-profile"></a>

## Choose a Profile by Task

Pick the pre-compiled profile that matches your workflow—each profile mounts only the relevant domain plugins and `<= 10` model-visible skills so the agent stays fast and focused:

| What do you want to do? | Profile | Launch Command | Typical Deliverables |
|---|---|---|---|
| Vector overlay, CRS transforms, topology repair, flood screening & map preview | `gis-core` | `pnpm dsh --profile gis-core` | Reprojected `.gpkg`, spatial join/buffer layers, FID-linked 2D preview |
| DEM slope/aspect, static flood scenarios, PySheds watersheds & thematic maps | `gis-terrain-hydro` | `pnpm dsh --profile gis-terrain-hydro` | Slope/aspect/depth `.tif`, watershed boundaries, cartographic `.png` / `.zip` |
| Multispectral bands, Sentinel-2 NDVI, change detection & raster swipe studio | `gis-remote-sensing` | `pnpm dsh --profile gis-remote-sensing` | Native index & `ΔNDVI` `.tif`, change-class rasters, swipe & histogram views |
| Point clouds (PDAL), DEM-to-GLB 3D meshing, offline 3D sandbox & surveying | `gis-3d-survey` | `pnpm dsh --profile gis-3d-survey` | `<= 4 MiB` static `.glb`, geolocation receipt, offline sandboxed `viewer.html` |
| Authoring new GIS plugins, `SKILL.md` playbooks, MCP policies & `.dspack` packs | `gis-dev-authoring` | `pnpm dsh --profile gis-dev-authoring` | Validated plugin manifests, skill bundles, `.dspack` v3 archives |

*On headless or SSH hosts, append `--no-open` to any launch command above. The same 4 domain profiles plus `gis-pack-workbench-all` are also compiled as offline `.dspack` v3 bundles.*

<a id="run"></a>

## Quick Start

**Prerequisites (primary verified platform)**: Linux (`x86_64`) with `Node.js >= 24.9.0`, `pnpm@11.28.5`, `Bubblewrap` (`bwrap`), and `jq`, plus reference system GIS engines (Python 3 with GDAL/OGR and PROJ `proj.db`, NumPy, SciPy, Matplotlib, Pillow, QGIS `qgis_process`, GRASS GIS, PDAL, GNU Gama, and PySheds 0.5).

<a id="run-from-source"></a>

Run from source in 4 steps:

1. Install dependencies and build all workspace packages

```sh
pnpm install --frozen-lockfile && pnpm run build
```

2. Run a read-only environment check across all GIS profiles

```sh
node scripts/gis-doctor/cli.mjs --profile all --human
```

3. Launch a GIS workbench profile (opens http://127.0.0.1:3080; add --no-open on SSH/headless hosts)

```sh
pnpm dsh --profile gis-core
```

**4. Configure your model provider & workspace**: Open the local Web UI URL printed by `dsh`, add a local workspace folder, and configure your LLM provider API settings in the UI (never commit API keys to Git). See the [Web UI guide](docs/user/guide/index.md) for provider and workspace setup.

<details>
<summary>Regression suites, M6 benchmarks &amp; layered runtime specs</summary>

- **Business regressions (NYC flood screening + Raleigh terrain/hydrology/cartography)**: See [GIS business regressions](scripts/gis-regression/README.md) (`scripts/gis-regression/run-all.sh`).
- **Environment doctor details**: See [GIS environment doctor](scripts/gis-doctor/README.md).
- **M6 offline GPU guardrails, 108-plugin platform audit & R05 scientific benchmarks**:

```sh
node scripts/gis-m6/verify-gpu-backends.mjs
node scripts/gis-m6/audit-platform-matrix.mjs
node scripts/gis-m6/run-r05-benchmarks.mjs
```

- **Declarative Conda / Pixi / OCI deployment layers**: See `deploy/README.md` (`gis-runtime-core`, `gis-runtime-rs`, `gis-runtime-3d-cpu`, and RTX 4060 8 GB guarded `gis-runtime-3d-gpu`).

</details>

<a id="why-this-architecture"></a>

## Why This Architecture?

1. **Fixed Small Toolset + On-Demand Discovery + Lightweight Skills (Not 108 Tools in One Prompt)**: Stuffing 108 geospatial tools into every LLM turn balloons context cost and degrades tool accuracy. Master GIS Harness exposes a focused per-profile surface, pairs it with read-only `gis_discover_capabilities` plus `agent/pre-step` dynamic context bridging, and encodes domain procedure into 22 lightweight `agentskills`-compatible `SKILL.md` files (`<= 10` model-visible per profile, plus user-only `skill-gis-environment-diagnosis`).
2. **Two-Layer Distribution (Atomic Plug-and-Play + `.dspack` v3 Packs)**: Inspired by the HDSL / PackForge ecosystem, `gis-bundle-manifest` compiles a single source of truth into both atomic Cordis packages and domain-scoped `.dspack` v3 packs—without modifying the upstream `apps/web` shell.
3. **Anti-Hallucination Geospatial Guardrails**: Spatial workflows fail silently when coordinates or receipts are guessed. The workbench enforces offline projected Canvas 2D rendering, explicitly refuses unknown-CRS layer overlays, validates cross-plugin data contracts, and binds outputs to SHA-256 provenance receipts with explicit scientific status badges (`VERIFIED` vs `UNKNOWN`).
4. **Sandboxed Local Execution & Zero-Egress 3D Preview**: Heavy local GIS engines execute inside Bubblewrap (`bwrap`) isolated workers; MCP connectors pass pre-registration schema/allowlist/drift revocation in `mcp-client` with C03 task-level mutual exclusion between `gis-ext-qgis-processing` and `mcp-qgis-desktop`; and 3D GLB scenes render inside `<iframe sandbox="allow-scripts">` with `connect-src 'none'`.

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

<a id="verification-status-and-boundaries"></a>

## Verification Status and Boundaries

Master GIS Harness enforces strict, honest accounting that separates engineering builds, offline contracts, real-host business runs, and scientific accuracy benchmarks:

- **Verified (`PASS`)**: Offline frozen install & 10/10 build gates on Linux; 108 canonical plugins & E1–E5 real-host workflows (including live `deepseek-flash` showcase runs above, real QGIS 3.44.12 + C03 mutex, and Playwright 2D/3D E2E); 22 skills (L1/L2) & 5 `.dspack` v3 packs reinstalled offline under `bwrap --unshare-net`.
- **Partially Scoped / Honest Accounting**: D01–D07 cross-plugin contracts pass 51/51 standalone (local runtime D01/D04/D05/D06 `PASS`, D03 `PASS_WITH_CALLER_JOIN`, D02/D07 `PARTIAL` where optional offline wheels are absent); R05 scientific benchmarks are `PARTIAL_SCOPE_PASS` across 5 domains and tracked independently of engineering builds.
- **Explicitly Deferred or Guardrail-Only**: Cloud connectors (`earth-engine`, `ogc-processes`) are `DEFERRED_BY_USER`; heavy GPU backends (COLMAP, ODM, RS GeoAI) have verified RTX 4060 8 GB VRAM guardrails and 9/9 refusal/cleanup checks (`BACKEND_ARTIFACT_ABSENT` until external CUDA wheels/OCI images are supplied); non-Linux cross-platform counts are `STATIC_AUDIT_ONLY`.

<details>
<summary>Full 10-area verification &amp; boundary matrix (plus three-matrix distribution accounting)</summary>

| Area | Status | Scope & Explicit Boundaries |
|---|---|---|
| **Offline Frozen Install & Build** | Verified (`PASS`) | `pnpm install --frozen-lockfile --offline` and 10/10 build gates verified on Linux. |
| **108 Canonical Plugins & E1–E5 Workflows** | Verified (`PASS`) | NYC flood screening, Raleigh 20/20 hydrology/cartography, Sentinel-2 NDVI, 3D CPU→GLB, real QGIS 3.44.12 E5 + C03 mutual exclusion, and Playwright Web/3D E2E (plus live `deepseek-flash` showcase captures). |
| **22 Lightweight Skills & 5 `.dspack` v3 Packs** | Verified (`PASS`) | L1 static checks 22/22, L2 real DSH offline load, User-only refusal, and `bwrap --unshare-net` offline empty-cache reinstall verified; paired L3 blind-eval depends on an external model provider. |
| **D01–D07 Cross-Plugin Data Contracts** | Verified with Honest Accounting | 51/51 standalone contracts pass; local runtime: D01/D04/D05/D06 `PASS`, D03 `PASS_WITH_CALLER_JOIN`, D02/D07 `PARTIAL` (offline PyCOLMAP/NumPy 2.4.6/PySAL wheels absent; missing external binaries fail closed cleanly). |
| **R05 Scientific Accuracy Benchmarks** | Partial Scope Verified (`PARTIAL_SCOPE_PASS`) | Independent of engineering PASS; verified on registration, Sentinel-2 L2A decoding & NDVI (atmospheric retrieval not certified), D8 hydrology (Raleigh crop & analytical plane), RINEX 3.04/2.11 header/timing (`ext-rtklib` absent), and PDAL 2.9.3 SMRF synthetic LAS ground filtering. |
| **Cloud Connectors (`earth-engine`, `ogc-processes`)** | Deferred (`DEFERRED_BY_USER`) | Offline contracts and local host packaging verified; live cloud account integration is currently deferred. |
| **Heavy GPU Backends (COLMAP, ODM, RS GeoAI)** | Guardrails & Refusal Verified (`BACKEND_ARTIFACT_ABSENT`) | RTX 4060 (8 GB CUDA) hardware probe, 8 GB VRAM guardrails (`deploy/`), 9/9 plugin refusal/cleanup checks (0 leaks), and 4/4 RS CPU paths verified; full GPU runtime release requires supplying admitted offline CUDA wheelhouses/OCI rootfs and running on-device OOM/numerical checks. |
| **Cross-Platform Matrix (108 Plugins)** | Linux Verified / Non-Linux `STATIC_AUDIT_ONLY` | Static source audit across all 108 canonical plugins: Linux **106 native / 2 remote-only / 0 reject**; macOS and Windows **12 native / 96 Linux-container-or-remote-only / 0 reject** (`STATIC_AUDIT_ONLY`, not executed on macOS/Windows hosts). |
| **HDSL / PackForge External CLI** | Optional (`PENDING_HOST_TOOL`) | `.dspack` v3 / `manifest v5` protocol round-trip and relocation verified locally; full GIS fork workbench launches via `pnpm dsh --profile <name>` or container. |
| **Scientific Claims Boundary** | Receipt-Bound | Automated outputs carry explicit receipt hashes and scientific status badges (`UNKNOWN` when evidence is absent); high-stakes engineering, surveying, or remote-sensing retrieval still requires field control and expert review. |

- **Three-matrix compatibility accounting**: Independently verified across (1) Stock upstream DSH atomic allowlist (3 pure-host packages), (2) Pinned GIS fork `.dspack` v3 packs (all 5 packs verified offline in empty `DSH_HOME` under `bwrap --unshare-net`), and (3) `.dspack` v3 / `manifest v5` protocol round-trip and relocation.

</details>

<a id="repository-layout"></a>

## Repository Layout

<details>
<summary>Expand directory overview</summary>

| Path | Purpose |
|---|---|
| `packages/gis/` | 108 canonical GIS domain & workbench plugins (plus shared runtime helpers) |
| `packages/bundle/gis-*` | 5 compiled GIS workbench profiles (`gis-core`, `gis-terrain-hydro`, `gis-remote-sensing`, `gis-3d-survey`, `gis-dev-authoring`) |
| `packages/mcp/` | `mcp-client` pre-registration policy hook and `mcp-qgis-desktop` connector |
| `packages/skill/skill-gis-bundled/` | Single thin DSH registration shell for the 22 open-format skills |
| `skills/` | 22 lightweight `agentskills`-compatible `SKILL.md` directories |
| `deploy/` | Layered Conda, Pixi, and OCI Dockerfiles (CPU and RTX 4060 8 GB GPU specs) |
| `scripts/gis-*` | Environment doctor (`gis-doctor`), business regressions (`gis-regression`), data contracts, pack verification, and M6 GPU/matrix/R05 runners |
| `docs/assets/showcase/` | Compressed real-model Headless browser showcase screenshots |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Upstream DeepSeek Harness core runtime, host, Web, CLI, and Desktop layers |

</details>

## Development

Start with the [development guide](docs/development.md), [architecture documentation](docs/architecture.md), and [CONTRIBUTING.md](CONTRIBUTING.md). For coding agents working inside this repository, follow [AGENTS.md](AGENTS.md).

## Acknowledgements

Master GIS Harness is built on [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) (pinned upstream baseline `dsh-v0.2.2-rc.1`, commit `66491b05e3`) and [Cordis](https://github.com/cordiverse/cordis). We gratefully acknowledge the upstream DeepSeek AI team and the open-source geospatial communities behind GDAL/OGR, PROJ, QGIS, GRASS GIS, PDAL, GNU Gama, and PySheds.

<a id="license"></a>

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
