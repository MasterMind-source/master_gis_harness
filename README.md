# Master GIS Harness

English | [中文](README.zh.md)

[Quick start](#run) · [Profiles](#choose-a-profile) · [Live showcase](#live-showcase) · [V4 validation](#validation) · [Architecture](#why-this-architecture) · [Verification limits](#verification-status-and-boundaries) · [Repository](#repository-layout) · [License](#license)

**Master GIS Harness** is an open-source workbench where an AI agent runs local GIS, remote sensing and surveying tools. You can inspect the results on an offline 2D map or 3D terrain model and check the files against SHA-256 receipts.

Pasting scripts into a model prompt fills the context window without checking the data. A buffer can silently use degrees instead of metres, a plausible map can conceal an unchecked output, and an unrestricted script can read host files.

**5 task profiles** select from **108 canonical GIS plugins** and **22 lightweight `SKILL.md` playbooks**. Offline `.dspack` v3 packs support reinstallation. The workbench rejects overlays with an unknown coordinate reference system (CRS). The [V4 evaluation](#validation) combined `bwrap` process isolation with `fs-sandbox` read restrictions.

> **[Safety notice](SAFETY.md)** · This experimental software can execute commands. Use a disposable environment and copies of your data. A standard launch does not set up the V4 isolation or spending limit.

![NYC flood screening results beside a projected map with subway entrance 34 selected](docs/assets/showcase/00-workbench-hero.png)

*In `gis-core`, select a row to locate the same feature on the map. Here, FID 34 is W 8 St–NY Aquarium.*

<a id="live-showcase"></a>

## Live showcase

These Chromium captures show `deepseek-flash` working with public datasets in a local `dsh` workbench. The four examples are separate from the [six V4 runs](#scorecard).

### 1. New York City flood screening · `gis-core`

![NYC GeoPackage layers and the attribute table with FID 34 highlighted](docs/assets/showcase/01-nyc-flood-core.png)

- **Task** · How many of the 2,120 MTA subway entrances intersect a PFIRM flood zone or lie within 25 m or 50 m of one?
- **Toolchain** · Repair and project flood polygons during staging. Use `vector.reproject`, `vector.buffer` and `vector.overlay.intersection` in batches in `EPSG:26918`.
- **Verified readback** · Independent GeoPackage counts were **106 / 134 / 164 entrances** across **30 / 36 / 50 station complexes**, respectively. Each wider distance includes the previous count.

### 2. Raleigh terrain and inundation · `gis-terrain-hydro`

![Raleigh slope raster with a 2–98 percentile stretch and 32-bin histogram](docs/assets/showcase/02-raleigh-terrain-hydro.png)

- **Task** · Derive slope and aspect from a 224 × 224 USGS 3DEP digital elevation model (DEM), compare two static water levels and deliver a map.
- **Toolchain** · `terrain.derive`, GRASS `hydro.flood_scenario`, PySheds `hydro.watershed` and `map.produce`. Full-tile D8 routing returned `UNRESOLVED_FLOW`, so the watershed used a 48 × 48 window.
- **Verified readback** · Mean slope was **4.4397°** over 49,284 valid cells. Inundation covered **2.2305 km² at 90 m** and **2.8523 km² at 95 m**. The local watershed covered 82,200 m². Outputs included a slope GeoTIFF, PNG and ZIP.

### 3. Falls Lake vegetation change · `gis-remote-sensing`

![Swipe divider comparing two Sentinel-2 NDVI images with a histogram](docs/assets/showcase/03-sentinel2-ndvi-swipe.png)

- **Task** · Compare the normalized difference vegetation index (NDVI) in Sentinel-2 L2A imagery from 2024-02-19 and 2024-08-27.
- **Toolchain** · Apply the scene classification mask, run `raster.spectral_index`, approve the output hashes and run `raster.change_detect`. Compare dates with the swipe control.
- **Verified readback** · Mean ΔNDVI was **+0.17378** across 65,529 common valid pixels. Counts were 49,058 increases (≥ +0.05), 10,600 stable and 5,871 decreases. This sensitivity test used scale `0.0001` and offset `0`. The source STAC metadata specifies offset `−0.1`.

### 4. Offline 3D terrain · `gis-3d-survey`

![Raleigh terrain mesh in the sandboxed WebGL2 viewer beside its geolocation receipt](docs/assets/showcase/04-3dep-3d-sandbox.png)

- **Task** · Convert the Raleigh DEM to a static GLB within 4 MiB and inspect its position and geometry offline.
- **Toolchain** · Run `three_d.convert_surface`, approve the exact GLB SHA-256 and prepare the scene with `three_d.web.prepare_viewer`.
- **Verified readback** · The **1.71 MiB** mesh contained 50,176 vertices and 99,458 triangles in `LOCAL:raleigh`. The isolated viewer displayed `Receipt VERIFIED` and rendered the mesh without network access.

<a id="validation"></a>

## Controlled live validation: process and results

On 2026-12-17, the V4 evaluation used frozen public datasets and `deepseek-flash` with high reasoning effort. The strict test required zero tool errors. **Five of six runs passed**. Two rejections in Run 5 made the overall strict verdict **FAIL**. Independent checks of the final files passed **6/6**.

### How the evaluation worked

1. **Isolate the entire run.** One outer `bwrap` enclosed the `dsh` Web host and Playwright browser in a loopback-only network namespace with private `HOME`, `/tmp`, PID namespace and `/proc`. [`fs-sandbox`](packages/fs/fs-sandbox/src/index.ts) restricted canonical native reads to `/work` and `/inputs`. Bash, Python, native file tools and the GIS backend passed **28/28** checks. All four could read the workspace and read-only inputs. All probes for the host home, prior or sibling runs, credentials and grader files were blocked.
2. **Keep secrets outside and cap spending.** Only the external proxy held the real API key in memory. Each run used one Unix domain socket and a `socat` loopback bridge. The proxy admitted one request at a time, reserved the worst-case cost before sending, retained unsettled reservations and charged retries separately against a shared **¥12.00** cap. **9/9** offline budget, failure and concurrency tests passed. Session scans found **0** credential leaks.
3. **Count only verified reuse.** For a successful tool call, the immutable manifest must show publication before consumption, an explicit input role, a matching version and SHA-256 digest, and revalidation immediately before use. Deterministic offline replay passed **38/38** with **0** false hits. Tampering isolated the affected version and all its dependants while independent branches remained usable. A static audit of the change-monitoring skill found **0** hard-coded test values and detected **12/12** negative probes.
4. **Reopen every delivery independently.** Standalone Python checks (oracles) ran outside the GIS plugins. They recomputed rasters with GDAL, inspected vector geometry with OGR and implemented Horn terrain derivatives independently. Any tool error failed the strict run, even if the final artifact passed its oracle.

<a id="scorecard"></a>

### Six runs with `deepseek-flash`

The proxy settled **¥0.832497 CNY**. The reconciled server balance fell from ¥84.76 to ¥83.93, a **¥0.83 CNY** charge. Time runs from the first prompt to the final turn in each session, excluding setup, gaps between runs and settlement. Totals use unrounded milliseconds.

| Run | API requests | Tokens | Wall time | Cost (CNY) | Strict | Oracle |
|---|---:|---:|---:|---:|:---:|:---:|
| 1 · E0 control | 21 | 615,915 | 67.9 s | ¥0.186848 | PASS | PASS |
| 2 · E2 reuse | 16 | 452,410 | 51.8 s | ¥0.144616 | PASS | PASS |
| 3 · Wilson | 24 | 643,015 | 104.3 s | ¥0.166629 | PASS | PASS |
| 4 · Córdoba | 14 | 354,471 | 45.3 s | ¥0.124744 | PASS | PASS |
| 5 · W2 + W6 | 28 | 746,878 | 73.1 s | ¥0.188510 | **FAIL** | PASS |
| 6 · W3 | 5 | 44,461 | 8.8 s | ¥0.021150 | PASS | PASS |
| **Total** | **108** | **2,857,150** | **351.14 s** | **¥0.832497** | **5/6** | **6/6** |

### What the independent checks found

**Runs 1–2 · Manifest reuse.** Both runs used the same 512 × 512 Wilson subset and the same two-round prompt sequence. Round one computed the NDVI difference. Round two reused it to test different classification thresholds. Both runs retained files and context. Only `reuseEnabled` changed. GDAL confirmed identical differences and classifications over 261,424 common valid pixels. Publication counts sum available versions across snapshots, so a version can appear twice. **One pair cannot establish statistical significance, repeatable speedups or savings.**

| Run | `publish` | `read` | `revalidate` | `reuse_hit` | `false_reuse_hits` |
|---|---:|---:|---:|---:|---:|
| E0 | 11 | 0 | 0 | 0 | 0 |
| E2 | 19 | 4 | 1 | 1 | 0 |

**Run 3 · Wilson, North Carolina.** The Sentinel-2 regression computed NDVI separately for 2024-02-19 and 2024-08-27 with zero pixel error. Later minus earlier NDVI, split at −0.1 and +0.1, gave **63,709 decreases / 539,445 stable / 1,720,458 increases**. These sum to 2,323,612 valid pixels (232,361,200 m²). Serial batches for `east`, `rim` and `west` matched the oracle.

**Run 4 · Córdoba, Spain.** The blind holdout used Sentinel-2B L2A scenes from 2025-02-04 and 2025-07-21 on a 1,536 × 1,536 grid at 10 m (`EPSG:32630`). GDAL found **zero deviation** in both NDVI rasters, their difference, masks and classifications. The common valid area covered 2,333,359 pixels (233,335,900 m²). These two dates describe seasonal variation only.

**Run 5 · Natural Earth vector cleaning and delivery (W2 + W6).** **Strict FAIL** includes both rejections in 26 tool calls. The exporter rejected `outputs/delivery.zip` as an invalid export name. Then `fs-sandbox` blocked a native read of implementation files outside the allowed roots. The shell could still see the read-only runtime inside `bwrap`.

The agent reused the producer call ID in the same session and exported `delivery.zip`. Independent streaming extraction verified the GeoPackage SHA-256. OGR confirmed **14,240 valid polygons** with identical geometry bytes (WKB). **Oracle PASS** covers same-session `single-v1` vector delivery only. Cross-session receipt import and cross-wave multimodal delivery remain unverified.

**Run 6 · Raleigh USGS 3DEP terrain (W3).** An independent 3 × 3 Horn implementation checked slope and aspect on a 96 × 96 DEM. Each output had **8,836 valid pixels** with identical masks. Aspect errors use the shortest angular distance.

| Quantity | Mean absolute error (MAE) | Root mean square error (RMSE) | Maximum absolute error |
|---|---:|---:|---:|
| Slope | 0.00001052° | 0.00001325° | 0.00005861° |
| Aspect | 0.00052116° | 0.00163780° | 0.06490221° |

*Contains modified Copernicus Sentinel data 2024 and 2025.*

### Engineering checks on the merged branch

These package checks and builds were recorded separately from the live runs.

| Package | Behavior under test | Passed |
|---|---|---:|
| `fs-sandbox` | Canonical read roots configured through `DSH_FS_READ_ROOTS` | 35/35 |
| [`llm-deepseek`](packages/llm/llm-deepseek/src/tool-names.ts) | Reversible API names for dotted or non-ASCII tool IDs | 724/724 |
| `gis-data-workspace` | Versioned streaming pages, one-entry lookahead and a 1,000,000 offset limit | 11/11 |
| `gis-hydro-flood` | 65,536-pixel DEM limit, static GRASS inundation and GDAL readback | 27/27 |
| `gis-map-compliance` | PNG chunks, CRC checksums, schema version and numeric rule limits | 61/61 |

Merge verification passed `typecheck` **5/5**, `build:artifacts` **8/8** and `build:check` **2/2**. The V4 Gate 0 audit found **0 new failures and 0 new strict clones** relative to its incremental baseline. **Repository-wide Gate 0 remained RED** with 4 checks passing and 8 failing, including documentation and duplication. Historical lint and duplication debt remains.

<a id="choose-a-profile"></a>

## Choose a profile

Start with `gis-core` for vector data. Each [profile declaration](packages/gis/bundle-manifest/profiles.json) selects its plugins and exposes at most 10 skills to the model. Add `--no-open` on a headless host.

| Profile | Task | Launch from source | Typical output |
|---|---|---|---|
| `gis-core` | Reproject, buffer, join or repair vectors | `pnpm dsh --profile gis-core` | GeoPackage and linked map selection |
| `gis-terrain-hydro` | Model terrain, inundation and watersheds | `pnpm dsh --profile gis-terrain-hydro` | Slope and depth GeoTIFFs, thematic maps |
| `gis-remote-sensing` | Compare multispectral imagery | `pnpm dsh --profile gis-remote-sensing` | NDVI, change classes and swipe views |
| `gis-3d-survey` | Convert and inspect terrain | `pnpm dsh --profile gis-3d-survey` | GLB, geolocation receipt and offline viewer |
| `gis-dev-authoring` | Author plugins, skills and packs | `pnpm dsh --profile gis-dev-authoring` | Plugin manifests, `SKILL.md` and pack definitions |

The [five `.dspack` v3 packs](scripts/gis-pack/business.py) cover the first four profiles individually and together as `gis-pack-workbench-all`. The authoring profile runs from source.

<a id="run"></a>

## Quick start

Use a Linux x86_64 host and run the commands from the repository root. The [environment specification](scripts/gis-doctor/env-spec.json) lists required and optional probes for each profile. Individual tools can require additional libraries or data.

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

1. **Install and build.** Use the committed lockfile. An offline install also requires a populated pnpm store.

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

2. **Check the host.** Look for `ready` on your chosen profile. Fix missing required dependencies before launch. An optional `warn` can leave the profile ready while the affected tool remains unavailable. See the [GIS environment doctor](scripts/gis-doctor/README.md) for path overrides.

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **Launch the workbench.** Set `GIS_WORKSPACE_ROOT` to the absolute, canonical path of a dedicated data directory. It defaults to the launch directory. Start the profile and open the local URL printed by `dsh`.

   ```sh
   pnpm dsh --profile gis-core
   ```

4. **Select the workspace and model.** Choose the same directory in the [Web UI](docs/user/guide/index.md). Use **Settings → Models** to configure your provider. Keep keys out of Git. A first task with a copied dataset could be “List the layers and report each CRS and its units. Leave the files unchanged.” A hosted model requires network access and may incur charges.

<a id="why-this-architecture"></a>

## Architecture

The [profile compiler](packages/gis/bundle-manifest/compile.mjs) selects Cordis plugins and skills. The read-only `gis_discover_capabilities` tool helps the agent find available operations. Before each step, `agent/pre-step` supplies task context. The workbench links map and table selections by feature ID and checks receipt hashes before displaying verified artifacts.

```mermaid
flowchart TB
  User["User / agent session"] --> Host["DSH host + Cordis"]
  Host --> Profile["Task profile"]
  Profile --> Skills["Skill playbooks and discovery"]
  Profile --> Plugins["Selected GIS plugins"]
  Plugins --> Workers["Isolated local workers"]
  Workers --> Engines["GDAL / OGR, PROJ, QGIS, GRASS and other engines"]
  Host --> MCP["MCP policy checks"]
  MCP --> Desktop["QGIS Desktop"]
  Plugins --> Files["Workspace files + SHA-256 receipts"]
  Files --> Views["Offline 2D map, raster comparison and sandboxed 3D"]
```

The MCP client checks connector schemas and allowlists before registration. A task can use either native QGIS Processing or the QGIS Desktop connector. The 3D viewer runs in a sandboxed frame with `connect-src 'none'`.

<a id="verification-status-and-boundaries"></a>

## Verification status and boundaries

A receipt links a file to a recorded operation. An independent calculation checks specific values. Neither establishes scientific validity, legal approval or fitness for a safety-critical decision. The following checks cover different datasets and environments. Only the [scorecard](#scorecard) counts V4 live runs.

<details>
<summary>Scope and limits across ten areas</summary>

| Area | Evidence | Limit |
|---|---|---|
| 1. Installation and builds | Fedora 43 x86_64 clean-home Web smoke test with preinstalled dependencies and a warm package cache | The V4 smoke test used a scoped frozen install and skipped Desktop. Full-workspace installation hit lockfile conflicts on that revision. |
| 2. Plugins and workflows | E1–E5 included flood screening, terrain, NDVI, GLB, QGIS 3.44.12 and Playwright | The 108-plugin inventory exceeds the live sample. W4 (networks and interpolation) and W5 (3D and services) have V3 evidence only. |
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
| `docs/assets/showcase/` | Five original workbench screenshots |

## Development

See the [development guide](docs/development.md), [architecture](docs/architecture.md), [contribution guidelines](CONTRIBUTING.md) and [agent instructions](AGENTS.md).

## Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.1`) and [Cordis](https://github.com/cordiverse/cordis). We thank their maintainers and the open-source geospatial communities behind the engines used here.

<a id="license"></a>

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
