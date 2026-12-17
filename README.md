# Master GIS Harness

English | [中文](README.zh.md)

**One local GIS workbench where an AI agent runs specialist tools and you can verify the results.**

[![MIT License](https://img.shields.io/badge/license-MIT-17695c)](LICENSE) [![Node.js ≥ 24.9](https://img.shields.io/badge/Node.js-%E2%89%A524.9-17695c)](package.json) [![108 GIS plugins](https://img.shields.io/badge/GIS_plugins-108-21618c)](#why-this-architecture) [![5 task profiles](https://img.shields.io/badge/task_profiles-5-21618c)](#choose-a-profile) [![Offline packs](https://img.shields.io/badge/.dspack-v3_offline-21618c)](#packs) [![Real API verified](https://img.shields.io/badge/real_API-verified_runs-17695c)](#validation)

[Why](#why) · [Architecture](#why-this-architecture) · [Profiles](#choose-a-profile) · [Quick start](#run) · [Showcase](#live-showcase) · [Benchmarks](#validation) · [Contribute](#contribute) · [License](#license)

> **[Safety](docs/project/SAFETY.md)** · This experimental software can execute commands. Use a disposable environment and data copies. A standard launch omits the benchmark sandbox and request ledger. Hosted models can receive task data and incur charges.

<a id="why"></a>

## Why Master GIS Harness?

Which subway entrances are within 50 metres of a flood zone? To answer, you need to check units, buffer each point, join polygons and trace a mark on the map back to its source. Moving between desktop projects, command lines, Python notebooks and cloud services makes it easy to lose the coordinate system or confuse two versions of a file.

Master GIS Harness brings those tools into one agent session. Typed plugin contracts specify what each engine accepts. Short `SKILL.md` playbooks guide the sequence. Local workers can run in a sandbox, and SHA-256 receipts let you check which file a tool produced.

| Task | Traditional fragmented GIS | Master GIS Harness |
|---|---|---|
| Plan | Match commands and parameters across tools | Discover operations available in the active profile |
| Process | Carry paths, units and masks between applications | Check the coordinate reference system (CRS), units and input permissions before calculation |
| Review | Reconcile exported files with screenshots | Select the same feature on the map and in the table, then verify the output digest |

<a id="why-this-architecture"></a>

## Architecture and engines

Five layers connect a request to an inspectable result. The profile controls which tools the agent can see. Each adapter controls which inputs its engine can process.

```mermaid
flowchart TD
  A["1 · DSH + Cordis"] --> B["2 · Task profile + skills"]
  B --> C["3 · Typed GIS adapters"]
  C --> D["4 · Input checks + execution policy"]
  D --> E["Local engines"]
  D --> F["Approved connectors"]
  E --> G["Files + SHA-256 receipts"]
  F --> G
  G --> H["5 · Offline map, raster and 3D views"]
  P[".dspack v3"] -.-> B
```

1. **Agent and host.** DeepSeek Harness (DSH) loads plugins through Cordis. `gis_discover_capabilities` lists available operations. `agent/pre-step` supplies context before each step.
2. **Profiles and skills.** The [compiler](packages/gis/bundle-manifest/compile.mjs) assembles five profiles from a catalog of 108 canonical GIS plugins and 22 playbooks. Each profile exposes at most ten skills to the model.
3. **Engine adapters.** Plugins translate typed arguments into desktop, command-line or Python operations. A specialist plugin may require an approved dataset or a separate runtime.
4. **Isolation and receipts.** Workers check CRS, resource budgets and allowlists. MCP clients check connector schemas and policies. V5 used `bwrap` and `fs-sandbox` to confine processes and file reads. Receipts bind output hashes to calls.
5. **Workbench and distribution.** Review maps, raster comparisons and sandboxed WebGL2 scenes offline. Reinstall profiles from `.dspack` v3 archives. Live cloud operations still require a network connection.

### Capabilities and engine integration

| Domain | Operations and engines | Profile or separate setup |
|---|---|---|
| Vector and spatial analysis | GDAL/OGR and PROJ for data conversion, QGIS/PyQGIS for buffers and [spatial joins](packages/gis/spatial-join/README.md) | `gis-core` |
| Multispectral remote sensing | GDAL and NumPy for masked reflectance, [McFeeters NDWI](packages/gis/rs-spectral/) and zonal statistics | `gis-remote-sensing` with approved assets |
| Terrain and hydrology | GDAL Horn slope, NumPy/SciPy analysis, GRASS GIS and PySheds for flow and catchments | `gis-terrain-hydro` with optional hydrology tools |
| Thematic maps and compliance | PyQGIS layouts, PNG inspection and rule checks before ZIP delivery | `gis-core` or `gis-terrain-hydro` |
| 3D, point clouds and surveying | WebGL2 mesh picking, [PDAL](packages/gis/ext-pdal/README.md) LAS statistics and [GNU Gama](packages/gis/survey-adjustment/) levelling | `gis-3d-survey` for meshes. Configure PDAL and Gama separately. |
| Desktop and cloud connectors | QGIS Processing, QGIS Desktop via MCP, Google Earth Engine (GEE) and OGC Processes | `gis-dev-authoring` guides integration. Enable each connector separately. |

<a id="choose-a-profile"></a>

## Choose a task profile

<a id="packs"></a>

Start with the [profile](packages/gis/bundle-manifest/profiles.json) that matches your input. The [offline distribution](scripts/gis-pack/business.py) offers four standalone `.dspack` v3 packs or all four together in `gis-pack-workbench-all`.

| Profile | Start here for | Offline pack |
|---|---|---|
| `gis-core` | GeoPackage cleanup, buffers and joins | `gis-pack-core` |
| `gis-terrain-hydro` | Elevation grids, drainage and flood screening | `gis-pack-terrain-hydro` |
| `gis-remote-sensing` | Spectral indices and two-date comparisons | `gis-pack-remote-sensing` |
| `gis-3d-survey` | GLB conversion, inspection and point picking | `gis-pack-3d-survey` |
| `gis-dev-authoring` | Plugin, skill and pack development | Source only |

<a id="run"></a>

## Quick start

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

### From source to your first map

1. **Build the workspace.** Use the pinned package manager and lockfile. Offline installation needs a populated pnpm store.

   ```sh
   pnpm install --frozen-lockfile
   pnpm run build --serial
   ```

2. **Run [gis-doctor](scripts/gis-doctor/README.md).** Resolve missing required dependencies until your profile reports `ready`. A `warn` can leave a specific tool unavailable.

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **Launch a profile.** Point `GIS_WORKSPACE_ROOT` at a dedicated directory containing copies of your inputs. It defaults to the launch directory. Replace `gis-core` with your chosen profile and add `--no-open` on a headless host.

   ```sh
   mkdir -p "$HOME/gis-work"
   export GIS_WORKSPACE_ROOT="$(realpath "$HOME/gis-work")"
   pnpm dsh --profile gis-core
   ```

4. **Open the local URL printed by `dsh`.** Select the same directory in the [Web UI](docs/user/guide/index.md), configure a provider in **Settings → Models**, then describe the result you want. Keep credentials out of Git.

**With `gis-core`** · “Check the CRS and units of `entrances.gpkg`. If the projected units are metres, create a 50 m buffer around each entrance. Keep the source IDs and show the output layer.”

**With `gis-terrain-hydro`** · “Inspect `dem.tif`. Ask me if the elevation unit is missing. Compute slope in degrees and report how many valid cells contributed to the histogram.”

<a id="live-showcase"></a>

## Live workbench showcase

All **5/5** selected V5.1 sessions completed without errors or truncation. Playwright captured each live workbench at **2240×1260** on `gc25f8c02c4`, with the sidebar collapsed and a 35% chat / 65% workbench split. A scientific status of `UNKNOWN` means the preview lacks a bound scientific receipt.

### Run 1 · Which entrance intersects the flood screening area?

The agent checked EPSG:26918, buffered each entrance by 50 m and counted intersections. Select Canal St in the table and the map locates feature 28, traceable to `source_fid` 381.

![Canal St feature 28 highlighted on the flood overlay and in the attribute table](docs/assets/showcase/01-nyc-flood-core.png)

*MTA subway entrances (2024). NYC DOT / NYC Open Data using FEMA 2015 Preliminary FIRM (pFIRM). Screening only, without warranty. The archived layer lists no separate display licence. Do not infer property risk.*

### Run 7 · Where does the terrain steepen?

GDAL computed slope and aspect from the Raleigh elevation grid. An independent 3×3 Horn calculation checked both rasters. The 2nd–98th percentile stretch reveals slopes while the 32-bin histogram shows their distribution.

![Raleigh slope raster with percentile stretch and 32 histogram bins](docs/assets/showcase/02-raleigh-slope.png)

*Runs 7, 11 and 9 use the same public-domain USGS 3DEP grid (224×224). The CONUS service specifies NAVD88 heights in metres. The GeoTIFF omits the vertical CRS and band unit.*

### Run 5 · How does Falls Lake look on two dates?

The swipe compares the McFeeters normalized difference water index (NDWI) on 19 February and 27 August 2024. The histogram groups pixel values into 32 bins.

![Falls Lake NDWI grids for February and August with a swipe divider and 32-bin histogram](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

Both NDWI grids, weighted zonal statistics and SHA-256 receipts matched independent checks. As in all **5/5** selected sessions, the answer was complete and the visual checks found no errors or truncation. The model inspected both dates before computing the first date’s zonal statistics. That puts Run 5 outside the required sequence and leaves the strict Oracle at **4/5**.

*Contains modified Copernicus Sentinel-2 data (2024). NDWI alone cannot establish a change in water quality or extent.*

### Run 11 · Does the selected point lie on the mesh?

Run 10 converted the elevation grid to GLB. A separate session received approval for that exact hash. The offline WebGL2 viewer verified the receipt and returned XYZ coordinates within 1 mm of the Z-up mesh in an independent check.

![Sandboxed Raleigh terrain with a verified receipt and a selected 3D point](docs/assets/showcase/04-3dep-3d-sandbox.png)

### Run 9 · What went into the delivery ZIP?

PyQGIS rendered an A4 elevation map. The agent kept the rule report separate and exported the PNG using its production call ID. The checker reopened the PNG and ZIP. Technical checks **PASS**. Legal status and scientific validity remain **UNKNOWN**.

![Raleigh map preview with legend, north arrow, scale and export summary](docs/assets/showcase/05-raleigh-map-delivery.png)

<a id="validation"></a>

## Engineering verification and real API benchmark

<a id="scorecard"></a>

On 17 December 2026, the V5 evaluation used public data and `deepseek-flash`. On the same nine tasks, end-to-end passes rose from **2 to 6**. V5.1 tested the workbench layout and a corrected verifier on a smaller sample.

| Stage | Scope | Oracle | End to end |
|---|---|---|---|
| Wave 1 · `ga9b2bff635` | Unmodified baseline, 18 scored runs | 12/18 | 6/18 |
| Wave 2 · `ge613e09ae0` | One D00 batch addressed six P1 causes, nine matched runs | 6/9 → 8/9 | 2/9 → 6/9 |
| V5.1 · `gc25f8c02c4` | Five showcase tasks under the strict sequence rule | 4/5 | 4/5 |

**Showcase checks · 5/5.** All five selected sessions completed without errors or truncation and passed the independent numerical, raster, weighted zonal, SHA-256 and visual checks applicable to each task. The **4/5** strict Oracle excludes Run 5 because the model inspected both dates before the first date’s zonal statistics.

**Run 3 passed separately.** `verify_run_v2.py` bound the input directory correctly. All 230 reprojected features agreed with PROJ to a maximum error of **0 m** and the output returned `HASH_MATCH`. Earlier scores remain frozen.

**Guardrails.** Run 15 passed 1/1 paging case and 5/5 expected refusals. Cordis loaded 7/7 configurations. Isolation checks passed 28/28 across Bash, Python, native file access and the GIS backend. Evidence scans found 0 credential matches.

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

## Repository layout

| Path | Purpose |
|---|---|
| `packages/gis/` | GIS plugins, workbench extensions and shared runtime helpers |
| `packages/bundle/gis-*/` | Generated profiles and Cordis configuration |
| `skills/`, `packages/skill/skill-gis-bundled/` | Playbooks and their loader |
| `packages/mcp/` | Connector policies and QGIS Desktop integration |
| `packages/core/`, `packages/host/`, `packages/client/`, `apps/` | Agent runtime, host, clients and launchers |
| `deploy/` | Conda, Pixi and OCI runtime specifications |
| `scripts/gis-*/` | Environment checks, [workflow regressions](scripts/gis-regression/README.md), pack tests and benchmarks |
| `docs/assets/showcase/` | Five V5.1 widescreen captures |

<a id="contribute"></a>

## Development and contributing

Start with the [development guide](docs/development.md), [architecture](docs/architecture.md) and [contribution guidelines](CONTRIBUTING.md). For a reproducible GIS issue, include the profile, engine versions, CRS, units, a small shareable input and the expected result. Remove keys and private paths.

Keep the English and Chinese documentation in sync. Follow the [repository instructions](AGENTS.md) and run the relevant [workflow regressions](scripts/gis-regression/README.md) before submitting changes.

## Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.1`) and [Cordis](https://github.com/cordiverse/cordis). We thank their maintainers and the open-source geospatial communities behind the engines used here.

<a id="license"></a>

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
