# Master GIS Harness

English | [中文](README.zh.md)

[Quick start](#run) · [Profiles](#choose-a-profile) · [Live showcase](#live-showcase) · [V5 validation](#validation) · [Architecture](#why-this-architecture) · [Verification limits](#verification-status-and-boundaries) · [Repository](#repository-layout) · [License](#license)

**Master GIS Harness** is an open-source workbench where an AI agent runs local GIS, remote sensing and surveying tools. You can inspect the results on an offline 2D map or 3D terrain model and check the files against SHA-256 receipts.

Pasting scripts into a model prompt fills the context window without checking the data. A buffer can silently use degrees instead of metres, a plausible map can conceal an unchecked output, and an unrestricted script can read host files.

**5 task profiles** select from **108 canonical GIS plugins** and **22 lightweight `SKILL.md` playbooks**. Offline `.dspack` v3 packs support reinstallation. The workbench rejects overlays with an unknown coordinate reference system (CRS). The [V5 evaluation](#validation) combined `bwrap` process isolation with `fs-sandbox` read restrictions.

> **[Safety notice](SAFETY.md)** · This experimental software can execute commands. Use a disposable environment and copies of your data. A standard launch does not set up the V5 sandbox or request ledger.

<a id="live-showcase"></a>

## Live showcase

These five **2112×1550** screenshots come from the same Wave 2 build (`ge613e09ae0`). Playwright operated the live workbench after each turn. The images preserve the model’s errors and show what an operator could inspect.

### Run 1 · Which subway entrance did the map select?

![Canal St feature 28 selected on the flood layer and in the attribute table](docs/assets/showcase/01-nyc-flood-core.png)

The map and table agree on Canal St feature 28 (`source_fid` 381). The recovered session passed the file check, but the answer ended with `MALFORMED_RESPONSE`.

MTA subway entrances (2024). NYC DOT / NYC Open Data utilizing FEMA 2015 Preliminary FIRM — informational screening only, no warranty. The archived layer has no separate display license. This view cannot determine flood risk for a property.

### Run 7 · Where does the slope change?

![Raleigh slope with a 2–98 percentile stretch and a 32-bin histogram](docs/assets/showcase/02-raleigh-slope.png)

The stretch reveals local gradients. The independent check recomputed slope and aspect separately with a 3×3 Horn operator. Runs 7, 9 and 11 use the same 224×224 Raleigh elevation grid from USGS 3DEP (public domain). The CONUS service specifies NAVD88 metres. The GeoTIFF header omits the vertical CRS and band unit.

### Run 5 · How do the two lake images compare?

![Swipe divider over two Falls Lake NDWI grids with a histogram](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

Contains modified Copernicus Sentinel-2 data (2024). Both dates share 63,969 valid pixels. The McFeeters water index (NDWI), area-weighted statistics and swipe worked. The answer stopped at `max-tokens`. An index difference alone cannot establish a change in water extent.

### Run 11 · Can the viewer locate a point on the mesh?

![Offline Raleigh mesh, verified receipt and selected XYZ coordinates](docs/assets/showcase/04-3dep-3d-sandbox.png)

Run 10 built the GLB. Run 11 used a separate grant for its exact SHA-256. The WebGL2 viewer verified the receipt and rendered offline. An independent check placed the selected point on the Z-up mesh.

### Run 9 · What did the delivery check cover?

![Raleigh elevation map with legend, scale, north arrow and delivery steps](docs/assets/showcase/05-raleigh-map-delivery.png)

The preview stayed visible after export. The checker reopened the PNG and ZIP. Technical compliance **PASS** covers the tested rules. Legal status and scientific validity remain **UNKNOWN**.

<a id="validation"></a>

## V5 real API benchmark

On 2026-12-17, the unmodified Wave 1 build (`ga9b2bff635`) ran the **17+1-3-5-0** plan. It used 17 factory configurations (14 `A` and 3 `A*` with declared permissions) and one extension (`B`, Run 10 added only `surfaces`), three public datasets, five new captures and zero synthetic business data. All guardrail limits stayed in force.

The 18 scored runs include **17 runs submitted to `deepseek-flash`**. Run 11 failed during viewer registration before submission. Run 15 used two sessions, bringing the primary session count to 18. The first attempts of Runs 2 and 17 were interrupted. Restarts earned no baseline credit.

<a id="scorecard"></a>

### What passed?

The frozen Oracle independently checks files, calculations or expected refusals. End-to-end success also requires a complete, correct answer and applicable receipt and UI checks. Manual interactions earn no model credit.

| Check | Wave 1 · all 18 | Wave 1 · same nine | Wave 2 · same nine |
|---|---:|---:|---:|
| Frozen Oracle | 12/18 | 6/9 | 7/9 first paid attempt, 8/9 archived |
| End to end | 6/18 | 2/9 | 6/9 |

Wave 2 retested Runs 1, 2, 3, 5, 7, 9, 10, 11 and 14 on `ge613e09ae0`. Runs 2, 7, 9, 10, 11 and 14 passed end to end. Run 1’s first launch left no transcript. Recovery added one Oracle pass. Runs 1 and 5 both lacked a complete answer.

**Run 3 remains BLOCKED.** Both attempts produced `HASH_MATCH` for the output and 0 m maximum error against PROJ across 230 features. Line 1207 of the frozen Oracle selects the last directory listing, which covered the output directory or workspace root. Input verification remained unauthorized or unavailable. Neither attempt received credit.

### What did the fixes change?

Triage separated plan or fixture errors (6), host gaps (10), expected refusals (8) and product defects (7). One D00 batch addressed six P1 causes. Five passed targeted verification. One P2 area precision issue stayed outside the batch.

| Plugins | Tested change |
|---|---|
| `gis-vector-spatial-join`, GIS evidence query plugin | Preserve producer identity for delivery and verify output paths recorded by `vector.reproject`. Run 3 remains open. |
| `gis-stat-interpolation` | Report per-fold and pooled IDW errors to the model. |
| `gis-3d-web`, `gis-bundle-manifest`, `gis-data-preview` | Respect the mesh axis, isolate viewer activation and keep the static preview visible. |

Incremental Gate 0 found zero new failing commands and zero new strict clones. Repository-wide Gate 0 stayed **RED**, including four additional plugin README wrap diagnostics.

### Guardrails, timing and cost

Run 15 counted once. Paging passed **1/1**. Expected refusals passed **5/5** separately for stale or out-of-range pages, oversized elevation grids, missing CRS, truncated PNGs and reads outside the sandbox.

Runs 16–18 repeated the NYC task in fresh workspaces. Archived wall times including the Run 17 restart were **209.21, 366.61 and 158.44 s** from proxy launch through shutdown (mean 244.75 s, sample SD 108.54 s, range 208.18 s). First-request upstream SSE events arrived after 372, 410 and 621 ms. These events can precede text. Peak sampled CLI RSS was 361,300–365,056 KiB at five-second intervals plus startup and shutdown. Server caching was uncontrolled. Three samples describe variation only.

The real Cordis Loader registered 6/7 configurations in Wave 1 and **7/7** in Wave 2 after the viewer fix. Bash, Python, native file access and the GIS backend passed **28/28** isolation checks. Only the external proxy held the key. Evidence scans found **0 credential matches**.

Across both waves the account balance moved **¥83.93 → ¥81.27**. Of 519 requests, 515 settled with a peak-rate estimate of ¥5.608123. Four unresolved reservations totalled ¥6.304296. The account change includes activity between stages. Actual benchmark charges cannot be isolated from these figures.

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

A receipt links a file to a recorded operation. An independent calculation checks specific values. Neither establishes scientific validity, legal approval or fitness for a safety-critical decision. The following checks cover different datasets and environments. Only the [scorecard](#scorecard) counts V5 live runs.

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
| `docs/assets/showcase/` | Five original workbench screenshots |

## Development

See the [development guide](docs/development.md), [architecture](docs/architecture.md), [contribution guidelines](CONTRIBUTING.md) and [agent instructions](AGENTS.md).

## Acknowledgements

Master GIS Harness builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.2.2-rc.1`) and [Cordis](https://github.com/cordiverse/cordis). We thank their maintainers and the open-source geospatial communities behind the engines used here.

<a id="license"></a>

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
