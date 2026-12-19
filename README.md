# Master GIS Harness

**One workbench for agent-led GIS analysis, offline review and verifiable delivery.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![109 GIS plugins](https://img.shields.io/badge/GIS_plugins-109-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![18 offline packs](https://img.shields.io/badge/offline_packs-18-21618c)](#packs)

English | [中文](README.zh.md)

[Overview](#why) · [Architecture](#why-this-architecture) · [Offline packs](#packs) · [Profiles](#choose-a-profile) · [Quick start](#run) · [Showcase](#live-showcase) · [Benchmarks](#validation) · [Repository](#repository-layout) · [Contribute](#contribute) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This experimental software can execute commands. Use a disposable environment and data copies. Check sandbox settings and spending limits before launch. Hosted models can receive task data and incur charges.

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

The GIS-first design keeps the DSH session runtime and narrows the tools exposed to the model. Shared dependencies can still include development tools. Runtime mounts disable PTC and general shell dispatch. The model sees only the selected tools. In the Web file tree, you can group Shapefile companions, expand GeoPackage layers on demand or switch to the raw file list.

### 2.2 · Layered plugin system

The [GIS catalog](packages/gis/plugin-catalog/) lists **109 canonical plugins and 124 tool definitions**. A profile can draw from several tiers. The host checks availability and authorization separately.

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

Each source profile exposes at most 10 of the 22 bundled `SKILL.md` playbooks. Skills describe the inputs, operations and checks for a task.

1. **Start with the workspace.** Before the first request, the [context bridge](packages/preset/gis-context-bridge/) injects a bounded inventory of authorized files, available CRS and extents, selected packs, tools and skills.
2. **Activate tools at two levels.** Pack selection limits the installed capabilities. Within a pack, `gis_set_active_tools` selects the full set of deferred tools to expose on the next step. An empty list revokes them. [Discovery](packages/gis/agent-tool-discovery/) grants no permissions.
3. **Choose an operator.** A composite operator can combine normalization and weighted scoring in one call. Use separate operations when intermediate outputs or different spatial assumptions matter.
4. **Read the measurements.** For tools that emit `gis.receipt.v2`, the workbench renders delivery cards deterministically from `verifiedFacts`, including measured values and units. Check other claims against the output files.

<a id="packs"></a>

### 2.4 · Compiling task profiles and packaging by domain

[`profiles.json`](packages/gis/bundle-manifest/profiles.json) defines the tools, optional plugins and skill lists for all five profiles. [`compile.mjs`](packages/gis/bundle-manifest/compile.mjs) generates `bundle.json` and `cordis.patch.yml` under `packages/bundle/gis-*/` and supplies the same profile definitions to the pack builder.

| Profile activation mode (independent of coverage grade) | What the operator supplies |
|---|---|
| `A` · Factory profile | Select the stock profile and a workspace. Its default tools run with the required local dependencies. |
| `A*` · Conditional approval | Grant access to specific spectral assets or authorize a single GLB by SHA-256 for the viewer. A change to the file contents requires a new grant. |
| `B` · Professional extension | Configure the specialist plugin, engine and data access for the operation. |

The [balanced distribution](packages/gis/bundle-manifest/packs/) contains **18 `.dspack` archives** (format v3, manifest v5, `gis-composition`). One base, seven core and three extension packs divide ownership of **107 local plugins**. One flagship and six scenario micro-presets reference those packs. Earth Engine and OGC Processes are the two deferred cloud entries.

The launcher adds the base automatically. It checks the Ed25519 signature on the SHA-256 index against a separately trusted public key and verifies the archives before composing the selection. The flagship excludes `gis-pack-geoai-dev`. Select that extension directly and authorize it for each verification or launch. Script approval is separate.

Runtime coverage has two grades. **Grade A** covers the main algorithm or service path for 80 plugins. **Grade B** covers a limited adapter, preparation step or check for 26. GeoAI Lab has a [separate evaluation](#verification-status-and-boundaries). These grades describe exercised operations only. Scientific accuracy depends on the data and task.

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

### 2.8 · Free GeoAI Lab and bounded training monitor

[`gis-geoai-lab`](packages/gis/geoai-lab/README.md) runs individually approved Python scripts offline on CPU. Use `gis_geoai_kit` to split scenes geographically before tiling, track padding and project predictions back through a rotated affine transform.

On an RTX 4060, only approved trainers can use the isolated GPU worker. `APPROVED_TRAINER_SOFT_BUDGET` monitors VRAM and requests cancellation on excess use. It provides no hardware VRAM partition. Independent CPU workers evaluate held-out data with a fixed ONNX graph for detection or pure tensor weights in safetensors for linear models.

The [training monitor](packages/schedule/schedule/README.md) applies deterministic checks first. Memory violations or a lost heartbeat trigger cancellation. A stalled score, overfitting or a timer can request read-only AI advice. A cooldown, cost limit and five-call cap per task apply across restarts. The model cannot change training settings.

<a id="choose-a-profile"></a>

## 3 · Task profiles and quick start

### Route C desktop and CLI launcher

The [Tauri desktop launcher](apps/gis-launcher-desktop/README.md) and [CLI](packages/gis/launcher-core/README.md) share one core. Use native execution or OCI on Linux. On Windows 10, use WebView2 and Docker Desktop with a Linux backend. The desktop and credential store work on Windows. The complete Windows workflow used an adapted deployment, so the unmodified distribution still needs end-to-end confirmation.

1. Configure a private launcher directory, host policy, trusted build, signed pack directory, public key and OS credential store.
2. Create an instance, choose the runtime and packs, then check host health and verify the composition. Resolve missing dependencies before starting.
3. Open the workbench and use copies of your data. Each instance has its own workspace and home. Instances share usage accounting and the host budget. Stop the instance when finished.

### Source profiles

| Profile | Typical task | Model skills |
|---|---|---:|
| `gis-core` | GeoPackage cleanup, buffers and spatial joins | 8 |
| `gis-terrain-hydro` | Terrain profiles, drainage and flood screening | 8 |
| `gis-remote-sensing` | Spectral indices and two-date comparisons | 10 |
| `gis-3d-survey` | GLB conversion, inspection and point picking | 7 |
| `gis-dev-authoring` | Plugin, skill and pack development | 6 |

<a id="run"></a>

Run the source commands below from the repository root on Linux x86_64. Check the [environment specification](scripts/gis-doctor/env-spec.json) for your profile before installing specialist tools.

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

Open any image at full resolution. A preview marked `UNKNOWN` lacks a bound scientific receipt.

### Vector joins in Lower Manhattan

Of 230 MTA subway entrances, 19 fall in the preliminary flood zones. Compare the original points here with the 50 m buffers in the Windows example below. Both use NYC DOT / NYC Open Data and FEMA preliminary flood maps for screening only.

![Entrance points over flood polygons with linked records](docs/assets/showcase/01-vector-join.png)

### Restyle a selected elevation band

Select the 90–100 m band in the Raleigh map and send it back to the agent. The revised map highlights 12,195 cells in magenta and keeps the original file.

![Raleigh elevation map with the selected band recolored](docs/assets/showcase/02-map-selection.png)

### Compare two water levels

Raising the water level from 90 to 95 m adds 62.18 ha of connected inundation on this USGS 3DEP grid. Both extents reach the grid edge. The vertical datum is unconfirmed, so use this static comparison only for screening.

![Swipe divider between two water depth rasters and a histogram](docs/assets/showcase/03-flood-swipe.png)

<details>
<summary>Remote sensing, 3D, GeoAI and cross-platform examples</summary>

### Activate a vegetation mask on demand

After activation, the Landsat 8 mask identifies 41,956 of 65,534 valid pixels with NDVI ≥ 0.5. Those pixels are vegetation candidates. Forest classification needs additional evidence.

![Vegetation mask compared with the source index](docs/assets/showcase/04-vegetation-mask.png)

### Pick a point on a 3D surface

Rotate the offline WebGL2 view and pick a point on the Raleigh terrain mesh. The GLB contains 50,176 vertices and 99,458 triangles derived from USGS 3DEP.

![Terrain mesh with the WebGL2 pick inspector](docs/assets/showcase/05-terrain-webgl2.png)

### Monitor training on an RTX 4060

The monitor shows four read-only consultations over 40 epochs. Epoch 21 had the best validation score on tiles. Check the full scene separately before using detections.

![Training loss, validation scores and bounded AI advice](docs/assets/showcase/06-training-monitor.png)

### Inspect detections on the source grid

Compare predictions in dashed yellow with reference footprints in cyan on the held-out Rigaud scene. The successful matches and false alarms are visible at the same scale. Imagery and labels from the [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings) (2026, Apache-2.0).

![Building detections projected back onto four satellite image details](docs/assets/showcase/07-building-footprints.png)

### Select packs in the Linux launcher

Check the native runtime, choose packs for the terrain workspace and inspect shared usage before starting the instance.

![Linux instance settings and pack selection](docs/assets/showcase/08-launcher.png)

### Review a buffered overlay on Windows 10

In this adapted OCI deployment, 50 m buffers around 43 of the 230 entrances intersect flood zones. The 56 matching pairs include entrances that intersect more than one polygon.

![Windows workbench showing entrance buffers and flood polygons](docs/assets/showcase/09-windows-workbench.png)

</details>

<a id="validation"></a>

## 5 · Performance and accuracy

<a id="scorecard"></a>

### Five matched tasks

The same `deepseek-flash` model processed identical inputs for entrance buffers, two-date water indices, terrain derivatives, map delivery and 3D picking. One session per task and configuration ran in a fresh process. Both configurations received workspace context up front. The guided sessions prescribed steps, while the goal-based sessions requested a brief answer and allowed independent steps to run in any order.

| Total across five tasks | Step-by-step | Goal-based | Change |
|---|---:|---:|---:|
| Elapsed time from startup through shutdown | 590.463 s | 299.474 s | −49.3% |
| Input and output tokens, including cache hits | 1,304,329 | 342,315 | −73.8% |
| API requests including retries within the session | 59 | 25 | −34 |
| Summary fields that differed from output checks | 2 of 15 | 0 of 15 | −2 |

The goal-based summaries used deterministic rendering after the model turn. Across seven tasks, including vector cleanup and static inundation, **0 of 21** checked summary fields differed from the outputs. Only 10 of those fields came from native receipt facts. Check free-form model claims separately. Timings exclude offline scoring and summary rendering. Cache state and answer length varied.

Separate comparisons show when each optimization helps. Lazy activation reduced the first request from 10,075 to 6,873 input tokens on an urban raster. A composite suitability calculation cut compute time from 1,071 to 459 ms, but extra inspections increased total elapsed time by 2.9%.

<a id="verification-status-and-boundaries"></a>

### Geometry and detection accuracy

With rotation and asymmetric padding, the maximum affine round-trip error was **1.54 × 10⁻¹⁰ px**. Back-projection onto the source image differed from the GDAL inverse by at most **1.07 × 10⁻⁹ px** across 292 points. These errors measure coordinate arithmetic.

YOLO11n trained on Tangshan and used Cairo for validation. At confidence 0.35, full-scene mAP@0.50 fell from 0.5622 in Cairo to **0.0138** in Rigaud. Only 4 of 122 reference buildings matched, with 16 false positives and 118 misses. The 95th percentile center error was 16.09 px for those four matches. Cross-region accuracy was insufficient for operational mapping.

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
| `scripts/gis-*/` | Host diagnostics, pack assembly and offline verification |
| `docs/assets/showcase/` | Workbench, launcher and GeoAI views |

<a id="contribute"></a>

### Development and contributing

Start with the [development guide](docs/development.md), [architecture](docs/architecture.md) and [contribution guidelines](CONTRIBUTING.md). For a reproducible GIS issue, include the profile, engine versions, CRS, units, a small shareable input and the expected result. Remove keys and private paths.

Keep the English and Chinese documentation in sync. Follow the [repository instructions](AGENTS.md) and run the relevant [workflow regressions](scripts/gis-regression/README.md) before submitting changes.

### Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). We thank their maintainers and the open-source geospatial communities behind the engines used here.

<a id="license"></a>

### License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
