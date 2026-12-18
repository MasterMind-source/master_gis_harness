# Master GIS Harness

**One workbench for agent-led GIS analysis, offline review and verifiable delivery.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![108 GIS plugins](https://img.shields.io/badge/GIS_plugins-108-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![Offline packs](https://img.shields.io/badge/.dspack-v3_offline-21618c)](#packs) [![Real API verified](https://img.shields.io/badge/real_API-verified_runs-17695c)](#validation)

English | [中文](README.zh.md)

[Overview](#why) · [Architecture](#why-this-architecture) · [Offline packs](#packs) · [Profiles](#choose-a-profile) · [Quick start](#run) · [Showcase](#live-showcase) · [Benchmarks](#validation) · [Repository](#repository-layout) · [Contribute](#contribute) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This experimental software can execute commands. Use a disposable environment and data copies. A standard launch omits the benchmark sandbox and request ledger. Hosted models can receive task data and incur charges.

<a id="why"></a>

## 1 · Project overview and goals

Master GIS Harness is an open-source geospatial engineering workbench for AI agents, built on DeepSeek Harness (DSH) and Cordis. A task profile selects the tools and skills available in a session. The agent plans the work, GIS engines compute the results, and you can inspect the files and verify their origin offline.

1. **Combine GIS engines.** Local adapters connect GDAL/OGR, PROJ, QGIS, GRASS GIS, PDAL and PySheds. Desktop and cloud connectors require separate approval.
2. **Automate multi-step analysis.** The model discovers operations, plans dependencies, calls different engines and uses structured errors to correct inputs. Adapters handle engine-specific commands so prompts can focus on the requested result.
3. **Make execution safe, deterministic and verifiable.** Check coordinate reference systems (CRS), units and resource budgets before processing. Isolate execution with `bwrap` and `fs-sandbox`, then compare SHA-256 receipts and review outputs in the offline workbench.

<a id="why-this-architecture"></a>

## 2 · Overall architecture and core design

### 2.1 · Five-layer architecture

```mermaid
flowchart TD
  A["1 · Agent and host orchestration · DSH + Cordis"] -->|Task| B["2 · Task profile and skills"]
  B -->|Admitted tools| C["3 · GIS plugins and engine adapters"]
  C -->|Typed call| D["4 · Isolation, guardrails and receipts"]
  D -->|Files and hashes| E["5 · Offline workbench and distribution"]
  E -.->|Reinstall profile| B
```

| Layer | Responsibility |
|---|---|
| 1 · Agent and host orchestration | DSH manages the session and tool calls. Cordis registers plugins and binds their services. |
| 2 · Profiles and skills | A profile selects operations. Skills describe prerequisites, ordering and checks for a task. |
| 3 · Plugins and adapters | A plugin defines inputs and outputs. Its adapter maps them to local engine arguments or an authorized remote request. |
| 4 · Isolation and receipts | Policy checks constrain access and computation. Receipts connect a tool call to its output files. |
| 5 · Workbench and distribution | Review and export results locally. Distribute reusable task profiles separately as offline packs. |

GIS profiles limit DSH at four levels. Shared dependencies can still include development tools. Runtime mounts disable PTC and general shell dispatch. The model sees only the selected tools. In the Web file tree, you can group Shapefile companions, expand GeoPackage layers on demand or switch to the raw file list.

### 2.2 · Layered plugin system

The [GIS catalog](packages/gis/) covers **108 canonical plugins**. The four tiers below group them by responsibility. A profile can draw from several tiers.

| Tier | What it provides |
|---|---|
| **L0 · Shared runtime and infrastructure** | [Workspace discovery and paging](packages/gis/data-workspace/), metadata indexing, shared raster and vector helpers, resource limits, receipt verification and ZIP delivery with SHA-256 digests. The [offline workbench](packages/gis/data-preview/) supports 2D maps, raster Swipe, PNG and 3D views. |
| **L1 · General spatial processing** | Reproject coordinates, clean vector attributes, check topology, edit geometry, overlay layers and join features by location. Inspect rasters, compute [band and zonal statistics](packages/gis/raster-statistics/), apply raster algebra and reclassify cells. |
| **L2 · Domain analysis and engine adapters** | Multispectral indices, change detection, terrain derivatives, profiles, visibility, [static water-level flood screening](packages/gis/hydro-flood/), watersheds, spatial interpolation and regression, thematic maps and compliance checks. Convert terrain surfaces to GLB for sandboxed WebGL2 review. Native adapters include GDAL/OGR, QGIS, GRASS GIS, PDAL and GNU Gama. |
| **L3 · External desktop and cloud connectors** | The host authorizes [QGIS Desktop over MCP](packages/mcp/mcp-qgis-desktop/) by policy. Choose either that route or local PyQGIS processing for a given task. Remote connectors target GEE and OGC Processes. |

#### Capability and engine matrix by domain

| Domain | Operations and engines | Profile or separate setup |
|---|---|---|
| Vector and spatial analysis | GDAL/OGR and PROJ for data conversion, QGIS/PyQGIS for buffers and [spatial joins](packages/gis/spatial-join/README.md) | `gis-core` |
| Multispectral remote sensing | GDAL and NumPy for masked reflectance, [McFeeters NDWI](packages/gis/rs-spectral/) and zonal statistics | `gis-remote-sensing` with approved assets |
| Terrain and hydrology | GDAL Horn slope, NumPy/SciPy analysis, GRASS GIS and PySheds for flow and catchments | `gis-terrain-hydro` with optional hydrology tools |
| Thematic maps and compliance | PyQGIS layouts, PNG inspection and rule checks before ZIP delivery | `gis-core` or `gis-terrain-hydro` |
| 3D, point clouds and surveying | WebGL2 mesh picking, [PDAL](packages/gis/ext-pdal/README.md) LAS statistics and [GNU Gama](packages/gis/survey-adjustment/) levelling | `gis-3d-survey` for meshes. Configure PDAL and Gama separately. |
| Desktop and cloud connectors | QGIS Desktop via MCP, Google Earth Engine (GEE) and OGC Processes | `gis-dev-authoring` guides integration. Enable each connector separately. |

### 2.3 · Skill-driven agent orchestration

Exposing all 108 plugins at once fills the model context with similar tool descriptions. The model can drift to a different operation mid-task or invent parameters by mixing schemas. Each profile exposes **at most 10** of the 22 bundled `SKILL.md` playbooks to the model.

1. **Discover.** The read-only [`gis_discover_capabilities`](packages/gis/agent-tool-discovery/) distinguishes callable tools from candidates and reports backend readiness. Discovery grants no new permissions.
2. **Plan.** A skill orders the operations and checks. At `agent/pre-step`, the [context bridge](packages/preset/gis-context-bridge/) can inject a bounded summary of authorized datasets, including CRS and extent.
3. **Execute and recover.** Typed schemas constrain arguments. Deterministic error codes distinguish a correctable request from a missing prerequisite. For example, reduce an invalid page size, but pause dependent calculations if the CRS is unknown.

The `agent-loop` shares two retries between `MALFORMED_TOOL_ARGS_JSON` and `UNKNOWN_OR_INACTIVE_TOOL`. A `max-tokens` stop ends the turn. Start an explicit new user turn to regenerate the call. The original truncation stays on record and the agent never appends to partial JSON. Billing counts usage once per `requestId` across stream and message reports.

<a id="packs"></a>

### 2.4 · Compiling task profiles and packaging by domain

[`profiles.json`](packages/gis/bundle-manifest/profiles.json) defines the tools, optional plugins and skill lists for all five profiles. [`compile.mjs`](packages/gis/bundle-manifest/compile.mjs) generates `bundle.json` and `cordis.patch.yml` under `packages/bundle/gis-*/` and supplies the same profile definitions to the pack builder.

| Activation mode | What the operator supplies |
|---|---|
| `A` · Factory profile | Select the stock profile and a workspace. Its default tools run with the required local dependencies. |
| `A*` · Conditional approval | Grant access to specific spectral assets or authorize a single GLB by SHA-256 for the viewer. A change to the file contents requires a new grant. |
| `B` · Professional extension | Explicitly add a specialist capability and configure its runtime, such as the `surfaces` extension used for Run 10. |

[`business.py`](scripts/gis-pack/business.py) builds four standalone **`.dspack` v3** archives and one combined pack, `gis-pack-workbench-all`. All five passed offline reinstallation with `bwrap --unshare-net`, an empty cache and an empty `DSH_HOME`. The combined pack installs all four business profiles. Select one at launch.

**Task manifests** describe work on installed profiles without adding standalone `.dspack` archives. [Flood preliminary screening](scripts/gis-pack/tasks/flood-screening.json) uses `gis-terrain-hydro`. [Bi-temporal water body monitoring](scripts/gis-pack/tasks/bi-temporal-water.json) uses `gis-remote-sensing`. Run `node scripts/gis-pack/tasks.mjs` to validate and list steps, skills and expected artifacts.

Provision native engines separately using the Conda, Pixi or OCI specifications in [`deploy/`](deploy/). [`gis-doctor`](scripts/gis-doctor/) checks the host against each profile. Live cloud operations still require network access and authorization.

### 2.5 · Security isolation, guardrails and verifiable delivery

- **Local isolation.** On Linux, native `bwrap` restricts process writes. The default workspace policy still permits host reads. Use `DSH_FS_READ_ROOTS` to limit native file reads. Timeout or cancellation triggers backend process group cleanup.
- **Fail-closed checks.** Operations that require a known CRS or unit stop if it cannot be established. Workers reject inputs that exceed the applicable file size, vertex or pixel budget.
- **Offline 3D review.** The WebGL2 iframe uses `sandbox="allow-scripts"`. Its content security policy sets `connect-src 'none'` to block outbound connections from viewer scripts.
- **Verify delivery.** Match the producing call ID, recompute the file’s SHA-256 digest and compare it with the receipt before accepting an export. A match establishes file identity. Scientific validity requires separate evidence.

### 2.6 · From selection to delivery

Select a feature in the right pane, attach it to the conversation and reopen the result in the pane. The server binds a single-use nonce to the caller, session, request, workspace version, file digest, selection and CRS. The 3D viewer checks the iframe window, load generation, session challenge and object authorization before accepting a pick.

The optional visual probe sends an inline PNG only. A successful probe allows one separate map review after the `map.produce` receipt commits. A failed review leaves the receipt intact.

The four business profiles load `project-session` by default. To reuse outputs from approved producers across sessions, renew access. Before delivering a mixed GPKG and PNG ZIP, the host rechecks grants, original events, revision, file identity and current SHA-256 digests.

### 2.7 · Batch processing

Freeze a verified session as `workflow.v1.json`. The Web Host runs a SQLite queue in WAL mode under one lease. Closing the browser leaves the queue running. An uncertain publication pauses work for manual reconciliation.

The proxy enforces a hard spending limit including outstanding reservations. The exception supervisor sends the model only error codes, numbers and opaque IDs. Retries count toward the limit of one call per item and five per batch. Missing CRS sends the item directly to quarantine.

<a id="choose-a-profile"></a>

## 3 · Task profiles and quick start

| Profile | Typical task | Model skills | Standalone `.dspack` v3 |
|---|---|---:|---|
| `gis-core` | GeoPackage cleanup, buffers and spatial joins | 8 | `gis-pack-core` |
| `gis-terrain-hydro` | Terrain profiles, drainage and flood screening | 8 | `gis-pack-terrain-hydro` |
| `gis-remote-sensing` | Spectral indices and two-date comparisons | 10 | `gis-pack-remote-sensing` |
| `gis-3d-survey` | GLB conversion, inspection and point picking | 7 | `gis-pack-3d-survey` |
| `gis-dev-authoring` | Plugin, skill and pack development | 6 | Source only, excluded from the combined pack |

<a id="run"></a>

Use Linux x86_64 and run these commands from the repository root. Check the [environment specification](scripts/gis-doctor/env-spec.json) for your profile before installing specialist tools.

### System dependencies

| Scope | Dependencies | When you need them |
|---|---|---|
| Source build | Node.js ≥ 24.9.0, `pnpm@11.28.5` | Install and build the workspace |
| Linux isolation | Bubblewrap (`bwrap`), user namespaces, `/proc`, `prlimit`, libseccomp | Isolated workers and backends that filter system calls |
| Local GIS | Python 3, GDAL/OGR Python bindings, PROJ with `proj.db`, NumPy, Pillow | Raster and vector I/O, coordinate transforms, array and image processing |
| QGIS and mapping | `qgis_process` or `qgis`, PyQGIS (`qgis.core`), fontTools, CJK fonts | QGIS is required by the core, terrain and authoring profiles. Check Python bindings and fonts for map production. |
| Hydrology | GRASS GIS, PySheds 0.5 | The terrain profile requires GRASS. Watershed tools also need PySheds. |
| Specialist tools | PDAL, GNU Gama, SciPy, Matplotlib | Point clouds, survey adjustment, numerical analysis and plotting, respectively |

<a id="run-from-source"></a>

### Run from source in four steps

1. **Build the workspace.** Use the pinned package manager and lockfile. Offline installation needs a populated pnpm store.

   ```sh
   pnpm install --frozen-lockfile
   pnpm run build --serial
   ```

2. **Run [gis-doctor](scripts/gis-doctor/README.md).** Resolve missing required dependencies until your profile reports `ready`. A profile can be ready with a `warn` for an optional tool such as PySheds.

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **Launch a profile.** Point `GIS_WORKSPACE_ROOT` at a dedicated directory containing copies of your inputs. It defaults to the launch directory. Replace `gis-core` with your chosen profile and add `--no-open` on a headless host.

   ```sh
   mkdir -p "$HOME/gis-work"
   export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
   export DSH_FS_READ_ROOTS="$GIS_WORKSPACE_ROOT"
   pnpm dsh --profile gis-core
   ```

4. **Open the local URL printed by `dsh`.** Select the same directory in the [Web UI](docs/user/guide/index.md), configure a provider in **Settings → Models**, then describe the result you want. Keep credentials out of Git.

To switch profiles, follow the [GIS restart procedure](scripts/gis-doctor/README.md#run-diagnostics). Stop the old process, verify the port is free and run `dsh --profile <profile>`. Authenticate at the new URL and start a fresh session.

### Example prompts

**With `gis-core`** · “Check the CRS and units of `entrances.gpkg`. If the projected units are metres, create a 50 m buffer around each entrance. Keep the source IDs and show the output layer.”

**With `gis-terrain-hydro`** · “Inspect `dem.tif`. Ask me if the elevation unit is missing. Compute slope in degrees and report how many valid cells contributed to the histogram.”

**With `gis-dev-authoring`** · “Create a TypeScript plugin that counts WGS84 points and returns their bounding box. Run the sample and show me the review files.”

In a source checkout, `gis_author_trial` turns a short description into an ESM JavaScript starter, a TypeScript starter that compiles to `dist/index.js`, or a custom workbench manifest for read-only workspace inventory. Use a workspace outside the repository.

The trial runs in a disposable `DSH_HOME` under `bwrap`. It checks private file access, repository writes, environment variables and outbound connections. Unloading leaves zero tool registrations. The review files remain for you to inspect. The production host never loads the generated code.

<a id="live-showcase"></a>

## 4 · Live workbench showcase

All **5/5** selected V5.1 sessions completed without errors or truncation. Playwright captured each live workbench at **2240×1260** (16:9) on `gc25f8c02c4`, with the sidebar collapsed and a 35% chat / 65% workbench split. A scientific status of `UNKNOWN` means the preview lacks a bound scientific receipt.

### Run 1 · NYC entrance buffers and flood screening

The agent checked EPSG:26918, buffered each entrance by 50 m and counted intersections. Select Canal St in the table and the map locates feature 28, traceable to `source_fid` 381.

![Canal St feature 28 highlighted on the flood overlay and in the attribute table](docs/assets/showcase/01-nyc-flood-core.png)

*MTA subway entrances (2024). NYC DOT / NYC Open Data using FEMA 2015 Preliminary FIRM (pFIRM). Screening only, without warranty. The archived layer lists no separate display licence. Do not infer property risk.*

### Run 7 · Raleigh slope and aspect

GDAL computed slope and aspect from the Raleigh elevation grid. An independent 3×3 Horn calculation checked both rasters. The 2nd–98th percentile stretch reveals slopes while the 32-bin histogram shows their distribution.

![Raleigh slope raster with percentile stretch and 32 histogram bins](docs/assets/showcase/02-raleigh-slope.png)

*Runs 7, 11 and 9 use the same public-domain USGS 3DEP grid (224×224). The CONUS service specifies NAVD88 heights in metres. The GeoTIFF omits the vertical CRS and band unit.*

### Run 5 · Falls Lake NDWI Swipe

The swipe compares the McFeeters normalized difference water index (NDWI) on 19 February and 27 August 2024. The histogram groups pixel values into 32 bins.

![Falls Lake NDWI grids for February and August with a swipe divider and 32-bin histogram](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

Independent checks confirmed both NDWI grids, weighted zonal statistics, SHA-256 receipts and the Swipe comparison. The model inspected both dates up front, before computing zonal statistics for the first date. Run 5 therefore counts toward the five clean captures but falls outside the strict-sequence Oracle.

*Contains modified Copernicus Sentinel-2 data (2024). NDWI alone cannot establish a change in water quality or extent.*

### Run 11 · Offline 3D point picking

Run 10 converted the elevation grid to GLB. A separate session received approval for that exact hash. The offline WebGL2 viewer verified the receipt and returned XYZ coordinates within 1 mm of the Z-up mesh in an independent check.

![Sandboxed Raleigh terrain with a verified receipt and a selected 3D point](docs/assets/showcase/04-3dep-3d-sandbox.png)

### Run 9 · Map production and ZIP verification

PyQGIS rendered an A4 elevation map. The agent kept the rule report separate and exported the PNG using its production call ID. The checker reopened the PNG and ZIP. Technical checks **PASS**. Legal status and scientific validity remain **UNKNOWN**.

![Raleigh map preview with legend, north arrow, scale and export summary](docs/assets/showcase/05-raleigh-map-delivery.png)

<a id="validation"></a>

## 5 · Engineering verification and real-API benchmarks

<a id="scorecard"></a>

### V6 verification

| Version | Live tasks | Verified scope |
|---|---|---|
| V6.1 | Vector, terrain and hydrology, remote sensing and 3D | Runs 1, 5, 7, 9 and 11 passed **4/5** on the first attempt and **5/5** after repeating Run 1. Full 18-run certification remains separate. Local isolation passed **28/28** checks. |
| V6.2 | Selection, inline map review, mixed ZIP and batch supervision | **4/4** passed on the final revision. |
| V6.3 | Authoring, PDAL 2.9.3 point filtering and metric DSM, M3 PySheds 0.5 D8 flow direction and watershed, QGIS 3.44.12 `native:centroids` | Independent readback **4/4** and requested metrics **4/4** with `deepseek-flash`. The M3 trial needed one mount retry. |

Two additional model claims were wrong. The digital surface model spans **370 × 530 m**. Of 3,319 cells flagged for possible truncation, 892 lie on the grid edge and 2,427 lie inside. An upstream cell can touch the grid or a NoData boundary.

**GeoAI training remains BLOCKED.** The frozen `Image → YOLO` interface covers image input, spatial splitting before tiling, dataset assembly, training and optimization, then geospatial suppression of duplicate detections and reprojection. Five schemas and 33 negative tests cover the interface. The host detected an RTX 4060 and `cuInit(0)` succeeded. Training still requires an authorized public detection dataset, an approved GPU worker and full D14 registry synchronization. No CPU run counts as GPU evidence.

**Deferred in V6** · Custom plugin RPC, an installation marketplace, six new virtual environments, `gama-local`, PostGIS Server, STAC and OSM search, MCP writes, unapproved cloud connectors and GeoAI training.

### Earlier benchmarks

V5 used public data and `deepseek-flash` on 17 December 2026. Wave 2 compares the same nine tasks before and after fixes. V5.1 reports capture quality separately from the Oracle, which checks required steps as well as results.

| Check | Scope | Result |
|---|---|---|
| Wave 1 · `ga9b2bff635` | 18 baseline tasks | Oracle **12/18** · End to end **6/18** |
| Wave 2 · `ge613e09ae0` | 9 matched tasks | Oracle **6/9 → 8/9** · End to end **2/9 → 6/9** |
| V5.1 · `gc25f8c02c4` | 5 workbench sessions | Clean captures **5/5** · Strict-sequence Oracle **4/5** · End to end **4/5** |
| Run 3 · `verify_run_v2.py` | Corrected input directory binding, 230 reprojected features | Maximum error against PROJ **0 m** · `HASH_MATCH` · Original scores unchanged |
| Run 15 · Guardrails | Valid paging and expected refusals | **1/1** and **5/5** |
| Cordis Loader | Profile and extension configurations | **7/7** loaded |
| Isolation | Bash, Python, Native FS and GIS backend | **28/28** passed |
| Evidence scan | Archived test evidence | **0** credential matches |

<details>
<summary>Scoring, fixes and retry history</summary>

The Oracle checks files, calculations, required steps or expected refusals. End-to-end success also requires a complete, correct answer and applicable receipt and UI checks. Viewer interactions earn no model credit. The five refusals covered invalid pages, oversized grids, missing CRS, truncated PNGs and reads outside the sandbox.

**Wave 1 · 17+1-3-5-0** counted 17 stock configurations (14 `A` and 3 `A*` with declared permissions), one extension (Run 10 added `surfaces`), three public datasets, five captures and zero synthetic business inputs. Of 18 scored runs, 17 reached the API. Run 11 failed at registration. Run 15 used two sessions but counted once. Restarts for Runs 2 and 17 earned no baseline credit.

**Wave 2** addressed spatial join delivery, reprojection receipts, interpolation errors, mesh orientation, viewer activation and static previews. Five fixes passed targeted checks. Of Runs 1, 2, 3, 5, 7, 9, 10, 11 and 14, seven passed the Oracle on the first paid attempt. Recovering Run 1 brought the archive to eight. Runs 1 and 5 had incomplete answers. Run 3 remained blocked by input lookup in both waves.

**V5.1** used Chinese task descriptions and a 32,768-token output limit. Run 9 repeated after two skill lookup errors. The Run 5 image comes from the completed two-date session. Other attempts included an interruption, a misplaced receipt and a direct-write retry that ended with `MALFORMED_RESPONSE` before the August inspection.

</details>

<details>
<summary>Three-run variability and request accounting</summary>

Runs 16–18 repeated the NYC task in fresh workspaces. Archived wall times including the Run 17 restart were **209.21, 366.61 and 158.44 s** from proxy launch through shutdown (mean 244.75 s, sample SD 108.54 s, range 208.18 s). First-request upstream SSE events arrived after 372, 410 and 621 ms. These events can precede text. Peak sampled CLI RSS was 361,300–365,056 KiB at five-second intervals plus startup and shutdown. Server caching was uncontrolled. Three samples describe variation only.

| Window | Account balance (CNY) | Requests with usage | Peak-rate estimate (CNY) |
|---|---:|---:|---:|
| V5 Waves 1–2 | 83.93 → 81.27 | 515/519 | 5.608123 |
| V5.1 initial captures | 81.09 → 80.85 | 93/94 | 0.621570 |
| V5.1 Run 5 · misplaced receipt | 80.78 → 80.78 | 32/32 | 0.189316 |
| V5.1 Run 5 · direct-write retry | 80.69 → 80.69 | 5/5 | 0.020306 |

Balances cover the whole account and round to cents. Estimates cover settled requests. Four V5 reservations (¥6.304296) and one interrupted V5.1 request (¥1.100032) lack usage. For each Run 5 retry listed above, the proxy counted 128 more input tokens than the observer on the session title request. These figures cannot isolate actual charges.

</details>

<a id="verification-status-and-boundaries"></a>

<details>
<summary>Scope and limits across ten areas</summary>

| Area | Evidence | Limit |
|---|---|---|
| 1. Installation and builds | Fedora 43 x86_64 clean-home Web smoke test with preinstalled dependencies and a warm package cache | The V4 smoke test used a scoped frozen install and skipped Desktop. Full-workspace installation hit lockfile conflicts on that revision. |
| 2. Plugins and workflows | E1–E5 included flood screening, terrain, NDVI, GLB, QGIS 3.44.12 and Playwright | The 108-plugin inventory exceeds the live sample. V5 samples interpolation and offline 3D. It does not cover the full network or service workflows. |
| 3. Skills and packs | 22/22 static checks, offline skill loading and five pack reinstalls under `bwrap --unshare-net` with empty cache and `DSH_HOME` | Paired blind skill evaluation requires a model provider. |
| 4. Cross-plugin data | D01–D07 passed 51/51 standalone checks. D01, D04, D05 and D06 passed locally. | D03 requires a caller-side join. D02 and D07 had partial coverage due to missing offline wheels. |
| 5. R05 accuracy | `PARTIAL_SCOPE_PASS` for registration, Sentinel-2 decoding and NDVI, D8, RINEX headers and timing, and synthetic LAS filtering | Atmospheric retrieval and full GNSS processing remain outside this scope. |
| 6. Cloud connectors | Offline packaging and checks for Earth Engine and OGC Processes | Live account integration deferred. |
| 7. GPU backends | RTX 4060 8 GB limits and 9/9 refusal and cleanup tests | COLMAP, ODM and remote sensing GeoAI need approved CUDA artifacts and on-device numerical and memory tests. |
| 8. Platforms | Static inventory for Linux lists 106 native and 2 remote-only plugins | macOS and Windows each list 12 native and 96 container or remote plugins. Both are static audits only. |
| 9. Distribution | Three host-only packages on stock DSH, five packs on the GIS fork and local `.dspack` v3 / manifest v5 round trips and relocation | External HDSL / PackForge CLI integration remains pending. |
| 10. Scientific review | Missing evidence leaves the status `UNKNOWN` | Surveying and remote sensing decisions still need field controls and expert review. |

</details>

<a id="repository-layout"></a>

## 6 · Repository and development

### Repository layout

| Path | Purpose |
|---|---|
| [`config/`](config/), [`config/vitest/`](config/vitest/) | TypeScript, bundling and lint settings, plus specialized Vitest configurations |
| [`docs/project/`](docs/project/) | [Safety](docs/project/SAFETY.md), [SDK benchmark setup](docs/project/BENCHMARK.md) and [brand guidelines](docs/project/BRAND_GUIDELINES.md) |
| [`docs/generated/`](docs/generated/) | Generated dependency catalog and persistence schema in JSON |
| `packages/gis/` | GIS plugins, workbench extensions and shared runtime helpers |
| `packages/bundle/gis-*/` | Generated profiles and Cordis configuration |
| `skills/`, `packages/skill/skill-gis-bundled/` | Playbooks and their loader |
| `packages/mcp/` | Connector policies and QGIS Desktop integration |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Agent runtime, host, clients and launchers |
| `deploy/` | Conda, Pixi and OCI runtime specifications |
| `scripts/gis-*/` | Environment checks, [workflow regressions](scripts/gis-regression/README.md), pack tests and benchmarks |
| `docs/assets/showcase/` | Five V5.1 widescreen captures |

<a id="contribute"></a>

### Development and contributing

Start with the [development guide](docs/development.md), [architecture](docs/architecture.md) and [contribution guidelines](CONTRIBUTING.md). For a reproducible GIS issue, include the profile, engine versions, CRS, units, a small shareable input and the expected result. Remove keys and private paths.

Keep the English and Chinese documentation in sync. Follow the [repository instructions](AGENTS.md) and run the relevant [workflow regressions](scripts/gis-regression/README.md) before submitting changes.

### Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.1`) and [Cordis](https://github.com/cordiverse/cordis). We thank their maintainers and the open-source geospatial communities behind the engines used here.

<a id="license"></a>

### License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
