# GIS session tables

English | [中文](README.zh.md)

## Run domain test tables

[Core tools](g1.json) and [workspace, project and geometry checks](v6.json) use the same runner. For the resources row set `GIS_MAP_INPUTS` to a directory containing the original `maki-8.2.0.tgz` and `2024_Gaz_state_national.zip`. The plugins check their pinned digests. Missing inputs fail the row. Run each live row in a separate evidence directory to isolate sessions and cleanup.

For live tables and G8 launches that start a GIS Host, set `GIS_RESOURCE_BROKER_DB` to one absolute SQLite path in a private, user-owned directory outside the evidence and workspaces. Every launch in the batch shares this path. Start a new batch with an empty ledger on a host reserved for the test batch, since separate ledgers do not account for each other's reservations.

Each [G2 case](g2.json) sets `isolated: true` and requires one v2 tool call in a separate Session. Run the statistical and temporal rows with `L1_OCI`. Run the three network rows together with `L1_BWRAP` and set `GIS_NETWORK_RUNTIME` to the extracted, hash-checked NetworkX 3.6.1 wheel directory. Preserve table order within each deployment. Preparation supplies the training references, fitting supplies the validation manifest and graph construction supplies the routing inputs. A failed prerequisite provides no references. For in-memory weights and temporal queries the runner exports the persisted result and checks its bytes.

Run the [G3 remote sensing cases](g3.json) with `L1_BWRAP`. Set `GIS_G3_INPUTS` to the trusted parent of the [pinned sample directories](g3-inputs.json). Keep originals under `inputs/originals/` and the approved crops and declarations under `inputs/assets/`. Each row gets a separate workspace. The runner streams input hashes, checks disk receipts against the Session and reopens every declared file. A live run of the full table stores each row under its case ID. Detection covers fixed-scale template matching only.

Run the [G4 thematic cases](g4.json) with `L1_BWRAP` and set `GIS_G4_INPUTS` to the trusted parent of the [sample directories](g4-inputs.json). Each workspace gets only the pinned assets, including the geological wavelength grid. Keep the landslide CSV and MTBS archive under `inputs/originals/`. The reader compares the disk receipt with the call, input digests, full summary and every output. Partial geometry QC remains visible.

After a serial build, run `node scripts/gis-e2e/lazy-activation.mjs deepseek-flash` with `L1_BWRAP` and a fresh `GIS_E2E_EVIDENCE` directory for authorized live routing tests. The built GIS profile registers the thematic backends one at a time. The benchmark sends the selector, deferred names and registered descriptions to Messages. Only the selector runs. The permission cycle pairs each live request with a fully declared baseline using the same conversation. The baseline reply contributes usage only. Inspect `trials.json`, `requests.json`, `attempts.json` and `ledger.json` together.

Each [G5 case](g5.json) runs one native tool in its own Session. Use `L1_BWRAP` with `GIS_G5_INPUTS` pointing to a trusted directory. Put the [pinned inputs](g5-inputs.json) at their relative paths under `workspace/`, the SFCGAL libraries in `approved/`, the GeoRinex runtime in `georinex/` and both `gama-local` and `rnx2rtkp` at the top level. The runner checks the disk receipt against the call and reopens every listed output. Dotted readback keys select nested JSON fields.

Run each [G6 row](g6.json) as a separate one-element table, in order. Point `GIS_G6_INPUTS` at the [pinned](engines.mjs) `usgs-3dep.tif` and `areas.gpkg`. Use `L1_BWRAP` for GRASS and GeoPackage, `L1_OCI` for SAGA on `gis-oci-saga:v7` and for Whitebox, OTB and PostGIS on `gis-oci-cpu:v7`. Run the PostGIS command through `python3 -IB scripts/gis-e2e/g6-postgis.py <new-report.json> <command> ...` on Linux as UID 1000. The wrapper starts a UID 26 database on an anonymous socket volume, tests peer identity and write denials, checks the point IDs by distance and removes its containers and volume.

Run each [G7 case](g7.json) separately with `L1_BWRAP`. Set `GIS_G7_INPUTS` to the parent of the [pinned](g7-inputs.json) assets directory, `GIS_G7_WHEELS` to the solver and COLMAP wheel directory and `GIS_ODM_RUNTIME` to the approved ODM root containing `code` and `usr`. The checks compare native outputs and input hashes with the recorded call. For COLMAP the reader also compares per-image keypoints, verified pairs and inliers with the SQLite database.

For G8 set `GIS_TEST_PACKS` to the signed test packs and `GIS_E2E_EVIDENCE` to a fresh path per run. Run `node --import tsx/esm scripts/gis-e2e/g8-host.mjs --authorize-memory` for pack switching. Run the sibling scripts `g8-web.mjs --authorize-memory`, `g8-batch.mjs` and `g8-author.mjs` separately for Chromium selection, interrupted batch recovery and a sandboxed trial. These use live model calls. To select a Web pack, also pass `--pack <id>`. The runner refuses to start the isolated proxy if the memory grant is missing. The batch supervisor sends the draft and recovery summary through one proxy under a single budget cap. The worker starts with an empty environment and receives its draft over IPC. Promotion lasts only for the test session.

G8 Web and [persona runs](persona-harness.mjs) require the Chromium sandbox. For a live `e2e-pipeline` run, the caller must pass `--authorize-memory` to the harness. The first failed live run stops all remaining personas and viewports. The launcher deducts known commitments before reporting a proxy failure. Check `ledger.json` before restarting if the summary lists an unverified cost.

The Web smoke checks a station selection with model tools off. For a natural-language task, set `GIS_E2E_PROMPT` and run `node --import tsx/esm scripts/gis-e2e/g8-web.mjs --authorize-memory --enable-tools --stage-data <srcDir>`. Refer to inputs as `data/<filename>`. The run requires a model tool call and a matching successful result in a later request. Check the output files separately. Without a prompt, the task asks for the station file size and SHA-256 digest.

Web tool runs use the signed flagship test release by default. Set `TMPDIR` to an existing scratch directory with room for the signed test release and its install, separate from the evidence and workspace. Pass both `--include-dev --authorize-geoai-dev` to select and authorize the separate GeoAI and plugin authoring release for one launch. Pair this grant with `--enable-tools` for model tool calls. The [isolated launcher](live-host.mjs) provisions one trusted extension store and public key for the dev Host, activation, codecs and optional QGIS Processing.

In `session.json`, check each turn's `native.toolCalls` for canonical names, actions, structured arguments and JSON receipts. Correlate the calls with the provider requests before counting QGIS probes or verifying `gis.workflow.create` and `gis.workflow.validate`. Keep this evidence private since it includes tool inputs and receipts.

For terrain visibility and interval classification, select `--pack terrain-hydro --authorize-memory --enable-tools`. Pass `--pack-config '{"gis-raster-classification":{"maxIntervalCells":262144}}'` to enable classification with the runner's workspace-scoped defaults. The signed pack compiler replaces each supplied thematic configuration row in full. The Web runner fills the classification defaults before passing the row to the compiler.

For spatial queries, select `--pack vector-data --authorize-memory --enable-tools --spatial-db-catalog <template.json>`. Provide a private version 1 [catalog](../../packages/gis/spatial-db/README.md) with empty `sessionIds` on each approved dataset. Use paths relative to the staged workspace, with SHA-256 digests, revisions, layer primary keys and typed columns. Before submitting Turn 1, the runner writes a private catalog copy that grants only the live Session ID and records that grant in `session.json`. The template stays untouched.

For the dev extension loop, pass `--session-2 --include-dev --authorize-geoai-dev --authorize-memory --enable-tools` and set `GIS_E2E_WEB_TURNS` to a JSON array of objects with a `prompt` string. Add `"session":2` on the first prompt for Session 2. The runner opens a fresh Session in the same Web Host after the prior turn settles with zero pending requests, tool calls or approvals. It records the distinct IDs and Turn 1 reset, and submits the supplied prompt verbatim with zero injected inventory hints. To answer a specific extension card, set that turn's `approval` to an object such as `{"action":"author","extensionId":"local-example","decision":"allow"}`. Use `action:"revoke"` for the revocation turn. The runner matches the localized card to the Host audit and bound call and records its automated click and the Host decision in `web-approvals.json`.

Use a fresh evidence path with no hidden components. Optional `--stage-data <srcDir>` copies a public cache into a new `data/` directory inside the workspace. The source root may be hidden. Keep credentials outside the cache. Staging refuses traversal, links, hidden entries and existing destinations. For QGIS Processing set `GIS_QGIS_PROCESSING_SHA256` to the trusted executable digest in 64 lowercase hexadecimal digits. The optional `GIS_SCIENTIFIC_MEMORY_TIER_GIB` accepts only `6`.

Run `node --import tsx/esm scripts/gis-e2e/g6-negative.mjs grass saga whitebox otb spatial` and then run the same command with only `postgis` through the wrapper. The negative tests hold a running raster command or an open read transaction after staging a file. They check the shared sandbox deadline and abort paths, descendant exit, OCI exit 137 and destruction, publication events and cleanup. Each JSON line records one successful interruption. Database probes use test queries and report no plugin-level timeout code.

Use Node 24.9+ from this checkout with the installed workspace dependencies. Set `GIS_SANDBOX_MODE` to `L1_BWRAP` or `L1_OCI`. The native fixture needs the approved `GIS_GAMA_BINARY` and `GIS_REGRESSION_RUNTIME` (the site-packages directory from the pinned regression wheels). OCI uses the local CPU v7 image.

Build the workspace before testing lazy activation. Run that suite with plain Node so the 3D viewer loads its bundled script and license from `lib/`. The other suites use `tsx` to resolve workspace source imports.

```sh
node --test scripts/gis-e2e/lazy-activation.test.mjs
find scripts/gis-e2e -maxdepth 1 -name '*.test.mjs' ! -name 'lazy-activation.test.mjs' -exec node --import tsx/esm --test --test-concurrency=1 {} +
node --import tsx/esm scripts/gis-e2e/table-runner.mjs --mock scripts/gis-e2e/w4.json
```

For an authorized Linux run, build the repository first. Set `GIS_TEST_PACKS` to the signed balanced pack directory and `GIS_E2E_EVIDENCE` to a new private directory outside the checkout. Replace `--mock` with `--live` and append `<model> <max-response-tokens> --authorize-memory`. The dedicated launcher process verifies the flagship pack, authenticates the local workbench and sends each Messages request through its host-only proxy. For live tables, G8 and lazy activation, set `GIS_LAUNCHER_ENV_FILE` to the canonical absolute path of a regular file outside the evidence tree. Only the proxy reads the key. Missing or unavailable credentials stop the run with `UNVERIFIED`. The table Host executes the tools in the same workspace. It calls the preview service directly. The ledger caps a serial table run at 8,388,608 test units by default. Set `GIS_E2E_BUDGET_CAP` to lower it. For a currency budget, supply the cap together with `GIS_E2E_INPUT_RATE` and `GIS_E2E_OUTPUT_RATE` in integer billionths per token. The cap cannot exceed four full-context reservations at the higher price. Runs retain the workspace, JSONL Sessions, request timings, trace, scan counts and SQLite database for independent checks. Test units do not estimate provider charges. Mock runs use synthetic responses and remove their temporary files. Both modes run serially and return a nonzero exit code on failure.

For scenario 3, set `GIS_E2E_V14=1` and the independently verified `GIS_LAUNCHER_NODE_SHA256` to enable discovery and digest binding for the signed test release. Supply both `GIS_LAUNCHER_PYTHON` and `GIS_LAUNCHER_PYTHON_SHA256` for a custom interpreter. The proxy uses the versioned offline USD tariff for the exact model ID and rejects explicit input or output prices. `GIS_E2E_BUDGET_CAP` counts billionths of a dollar and defaults to four full-context reservations. `launcher-verification.json` records the verified digests, pricing version and rates.

For a live matrix run from a checkout with linked workspace dependencies, point `--release-install` at the pack generator output containing `balanced/` and `runtime/gis-runtime-closure.json`. The isolated launcher validates the materialized runtime and installs it as a signed `dev-test` release.

Journey C sends the baseline PNG inline through the metered image route. Match the request ID in `image-replies.json` to `ledger.json`. The ledger counts base64 bytes. The PNG digest covers decoded bytes. A passing comparison requires a valid critique, an applied single-page revision and two checked renders. The runner retains `before.png`, `after.png`, the corresponding QPTs and `revision.json` outside the published bundle. Check the pixel difference and the selected bundle in `journey-result.json`.

Journey D pins a verified asset snapshot and approves the four digests against the signed deployment. After the reprojection checkpoint, the runner injects an exited process as the SQLite lease owner before buffer dispatch. Check `journey-result.json` for the restored lease, original checkpoint receipts, one completed execution per node, and independent OGR readback linked to the artifact digests.

Journey E uses a materialized developer release with the prebuilt trial runner and keeps local authoring keys in private scratch storage outside the evidence. Check `session-2-operator.json` for discovery and execution of the snapshot published in Session 1. The Content Center clicks Reconnect while an isolated stdio MCP fixture holds a request. It checks the old generation in `draining` before releasing the request, then checks the new generation. The viewer denial exercises the local Host Gateway.

Use `--retry` with a single journey and the same `--out` to repeat an incomplete attempt. The runner preserves its scanned evidence under `batch/attempts/` after checking settlement and available budget. The new attempt uses the same matrix ledger.

Use `--verify --out <dir>` to reconcile completed journeys and archived attempts with the ledger and check their scan results without launching a journey.

Use `--summarize --out <dir>` after all five journeys pass. `summary/matrix-summary.json` records the observed pack coverage and batch costs. Add `--env-file <path>` with the credential file used for the journeys to scan the entire output tree for credentials and private keys. The isolated scanner writes `summary/scan.json`. A summary without `--env-file` records the private key scan in `summary/private-key-scan.json`.

## Prepare public scenario inputs

Use Python 3 with GDAL, NumPy and the drivers for the selected scenario. S3 needs the NetCDF and Parquet drivers, S4 needs the COG driver, and S5 needs `pdal` with LAS/LAZ support on `PATH`.

```sh
python3 -B scripts/gis-e2e/prepare-public-data.py --cache-dir "$GIS_PUBLIC_CACHE" --scenario s2
python3 -B scripts/gis-e2e/prepare-public-data.py --cache-dir "$GIS_PUBLIC_CACHE" --scenario s2 --validate-only
```

Set `GIS_PUBLIC_CACHE` to a local directory. Select `s1` through `s6` or `all`. Preparation uses public HTTPS sources without login. Each completed scenario has its own directory and `manifest.json` with source URLs, byte counts and SHA-256 digests. Existing scenarios and offline validation check the same manifests and GIS properties. Each GeoPackage must contain one layer with a name matching `[A-Za-z][A-Za-z0-9_]{0,62}`. The prefixes `gpkg_` and `sqlite_` are reserved regardless of case. Prepare a fresh cache if a layer name contains hyphens. A failed scenario reports `UNVERIFIED`. With `all`, the script checks the remaining scenarios before exiting with status 1. Stage the scenario directory when running the GIS workflow.

| Scenario | Public source and prepared inputs |
| --- | --- |
| S1 | NYC Open Data footprints clipped to Manhattan, with Chinese labels, WGS 84 and UTM GeoPackages, plus controlled duplicate and self-intersection cases. |
| S2 | Copernicus GLO-30 clipped to the Bear Mountain area on a north-up, square 30 m UTM grid. The GeoTIFF declares metre elevations referenced to EGM2008. |
| S3 | NOAA PSL monthly GPCP precipitation for 2024 in NetCDF and NYC Open Data building footprints clipped and converted to GeoParquet. Use a fresh S3 cache directory if it contains daily OISST. |
| S4 | Two Earth Search Sentinel-2 L2A scenes with 10 m green, red and near-infrared COGs and 20 m scene classification COGs in UTM. The Copernicus GLO-30 clip preserves its native one-arcsecond WGS 84 grid and EGM2008 elevations for spatial partitioning before reprojection. |
| S5 | USGS 3DEP points clipped to the terrain area in LAZ and a controlled GNU Gama one-dimensional leveling network with a 10 mm absolute observation tolerance. |
| S6 | NOAA GHCN station CSV filtered to the clipped NYC borough polygons. |

## Add a domain workflow

Readback replies are limited to 1 MiB. Raster statistics scan 512 × 512 windows and report valid cell counts and nodata. Vector output includes up to 128 sampled features, with each WKT capped at 2,048 characters and the rows limited to half the reply budget. Vector area is complete only when the reader can establish that it inspected every feature. Shapefile receipts must cover staged sidecars. GeoParquet and NetCDF report metadata, and LAS/LAZ reports header bounds and a classification sample of up to 128 points. ZIP verification streams stored and DEFLATE entries within an 8 GiB uncompressed budget.

Follow [w4.json](w4.json) and [the executable schema](verify.mjs). Each multi-tool row needs a unique ID, prompt and three to five distinct tool names with exact arguments, expected facts and independent readback fields. Use `$call0` for the first actual call ID. Other variables come from the trusted deployment. Only arguments and tool descriptions reach the model. The final JSON array must reproduce every v2 fact in tool order with no rounding or extra claims. The historical v1 QC reader alone cannot pass this check. Use `$ref` for the preceding workspace reference. Use `preview: true` to require hash-matched Host preview. Sum usage once per request ID, even when multiple tools share a request.

For other deployments call `runTable(rows, adapter, deploy, signal)`. The deployment receives a private directory and a cleanup registrar, then returns `{ctx, root, variables}` with a configured native Host and writable workspace. Keep transcripts and logs under that directory. The adapter returns Messages responses with unique IDs and measured usage. Register any additional file readers in [readback.py](readback.py). The reader checks `.geo.pdf` pages using rendered pixels and the georeferenced affine transform. Invalid sampled vector geometries report `READBACK_INVALID_GEOMETRY`. Missing producer grants, artifacts or checks fail the tool. Each table fixture covers its declared subset of the local catalog.
