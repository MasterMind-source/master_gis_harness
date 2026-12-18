# GIS session tables

English | [中文](README.zh.md)

## Run the W4 table

[Core tools](g1.json) and [workspace, project and geometry checks](v6.json) use the same runner. For the resources row set `GIS_MAP_INPUTS` to a directory containing the original `maki-8.2.0.tgz` and `2024_Gaz_state_national.zip`. The plugins check their pinned digests. Missing inputs fail the row. Run each live row in a separate evidence directory to isolate sessions and cleanup.

Each [G2 case](g2.json) sets `isolated: true` and requires one v2 tool call in a separate Session. Run the statistical and temporal rows with `L1_OCI`. Run the three network rows together with `L1_BWRAP` and set `GIS_NETWORK_RUNTIME` to the extracted, hash-checked NetworkX 3.6.1 wheel directory. Preserve table order within each deployment. Preparation supplies the training references, fitting supplies the validation manifest and graph construction supplies the routing inputs. A failed prerequisite provides no references. For in-memory weights and temporal queries the runner exports the persisted result and checks its bytes.

Each [G5 case](g5.json) runs one native tool in its own Session. Use `L1_BWRAP` with `GIS_G5_INPUTS` pointing to a trusted directory. Put the [pinned inputs](g5-inputs.json) at their relative paths under `workspace/`, the SFCGAL libraries in `approved/`, the GeoRinex runtime in `georinex/` and both `gama-local` and `rnx2rtkp` at the top level. The runner checks the disk receipt against the call and reopens every listed output. Dotted readback keys select nested JSON fields.

Use Node 24.9+ from this checkout with the installed workspace dependencies. Set `GIS_SANDBOX_MODE` to `L1_BWRAP` or `L1_OCI`. The native fixture needs the approved `GIS_GAMA_BINARY` and `GIS_REGRESSION_RUNTIME` (the site-packages directory from the pinned regression wheels). OCI uses the local CPU v7 image.

```sh
node --import tsx/esm --test --test-concurrency=1 scripts/gis-e2e/*.test.mjs
node --import tsx/esm scripts/gis-e2e/table-runner.mjs --mock scripts/gis-e2e/w4.json
```

For an authorized Linux run, build the repository first. Set `GIS_TEST_PACKS` to the trusted W2 balanced test release and `GIS_E2E_EVIDENCE` to a new private directory outside the checkout. Replace `--mock` with `--live` and append the model and provider response size in tokens. The dedicated launcher process verifies the flagship pack, authenticates the local workbench and sends each Messages request through its host-only proxy. Only that process reads the Linux memory credential. The table Host executes the tools in the same workspace. It calls the preview service directly. The ledger has no spending cap. Runs retain the workspace, JSONL Sessions, request timings, trace, scan counts and SQLite database for independent checks. The test tariff records accounting units only. Mock runs use synthetic responses and remove their temporary files. Both modes run serially and return a nonzero exit code on failure.

## Add a domain workflow

Follow [w4.json](w4.json) and [the executable schema](verify.mjs). Each multi-tool row needs a unique ID, prompt and three to five distinct tool names with exact arguments, expected facts and independent readback fields. Use `$call0` for the first actual call ID. Other variables come from the trusted deployment. Only arguments and tool descriptions reach the model. The final JSON array must reproduce every v2 fact in tool order with no rounding or extra claims. The historical v1 QC reader alone cannot pass this check. Use `$ref` for the preceding workspace reference. Use `preview: true` to require hash-matched Host preview. Sum usage once per request ID, even when multiple tools share a request.

For other deployments call `runTable(rows, adapter, deploy, signal)`. The deployment receives a private directory and a cleanup registrar, then returns `{ctx, root, variables}` with a configured native Host and writable workspace. Keep transcripts and logs under that directory. The adapter returns Messages responses with unique IDs and measured usage. Register any additional file readers in [readback.py](readback.py). Missing producer grants, artifacts or checks fail the tool. The W4 fixture covers a subset of the local catalog.
