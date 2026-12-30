# GIS business pack verification

English | [中文](README.zh.md)

Run `node scripts/gis-pack/tasks.mjs` to validate and list the [task manifests](tasks/). Each JSON file names a v3 business pack (manifest version 5), its profile, model skills, plugin and tool per step, and expected artifacts. The registry requires `kind: "task-manifest"` and `installablePack: false`. These files carry no packages. A matching profile installed from `gis-pack-workbench-all` also works.

Run `pnpm run build --serial` before packing. The build replaces top-level JavaScript in GIS packages that publish `lib/*.js` and preserves `lib/types/`. The pack builder skips package scripts and archives the files already on disk. Set `GIS_EXPERIMENTS_DIR` to an external build area and create an empty `PACK_OUT` directory under its `m4` subdirectory.

The builder writes legacy v3 archives under `packs/` and v3 `gis-composition` archives under `balanced/`. The latter contain the reviewed composition and disjoint plugin tarballs. The foundation also ships shared runtime packages. Scenario, flagship and compatibility alias archives carry pack references. The QGIS archive also carries the QGIS Desktop connector and its workspace MCP dependencies. The GeoAI developer archive includes the Skills declared by its active extensions under `skills/`. Run `python3 -B scripts/gis-pack/business.py verify-balanced "$PACK_OUT"` to check identities, ownership, payloads and the complete SHA-256 index.

Create the publisher key once on a trusted offline host. From the repository root, run `node scripts/gis-pack/sign.mjs release-build "$GIS_LAUNCHER_TRUSTED_DIR" "$PRIVATE_KEY_FILE"` with two unused absolute paths. Keep the private key outside the launcher and all payload directories. Retain the pair for later releases. Distribute the read-only launcher independently and pass the printed digest to the desktop compiler as `GIS_LAUNCHER_BUILD_SHA256`.

Build on the target platform and architecture. Use the same Node version and ABI for staging and signing. On Linux, run `pnpm --dir native/system run build:native` with `musl-gcc` and Node headers available to build `landlock-run` and the native addons. Set `BUILD_PYTHON` to the canonical absolute path of a trusted Python executable outside the inputs. Choose separate unused absolute paths for `MATERIALIZED` and `STAGE` outside the checkout and pack directories. Reserve `STORE` for the installing account.

```sh
python3 -B scripts/gis-pack/business.py build "$PACK_OUT"
node scripts/gis-pack/stage.mjs "$PWD" "$PACK_OUT/balanced" "$MATERIALIZED" --materialized
tool="$GIS_LAUNCHER_TRUSTED_DIR/scripts/gis-pack/sign.mjs"
node "$tool" stage "$MATERIALIZED/runtime" "$MATERIALIZED/balanced" "$STAGE" --materialized --build-python "$BUILD_PYTHON"
node "$tool" sign "$STAGE" "$PRIVATE_KEY_FILE" --build-python "$BUILD_PYTHON"
node "$tool" verify "$STAGE"
node "$tool" install "$STAGE" "$STORE"
```

`stage.mjs --materialized` writes `balanced/` and a link-free `runtime/` with `gis-runtime-closure.json`. It preserves package manifests, pins package names and versions, and records SHA-256 hashes for all payload files, including legacy sub-entries. Checkout files may share hardlinks. Staging copies their bytes into independent files and rejects file symlinks. Unversioned sub-entries may declare only entry metadata. All entry paths must stay inside the owning package. On Linux and macOS the signer requires the native entry and target binaries even if the manifests omit those dependencies. If a native binary is missing or a digest differs, rebuild the inputs and stage into fresh directories.

The trusted launcher and materialized runtime both inventory the Python helpers Doctor uses for the Linux Docker GPU fallback. The trusted launcher checks the runtime inventory and supplies its own `release-spki.txt` to the workspace and every installed copy of the sandbox runner. Signing rechecks the keys and inventory, compares archived runtime files with staged bytes using the trusted Python verifier, and signs the complete tree. For MCP dependencies, the verifier searches `node_modules` from the importing package up to the runtime root. On the installation host, use the independently distributed launcher for `verify` and `install`. Save the absolute path printed by the installer in [policy.directory](../../packages/gis/launcher-core/README.md#host-policy).

Both staging commands exclude the GeoAI developer pack by default. Append `--include-dev` to both to ship the authoring profile and prebuilt offline trial runner. Staging rejects a missing, empty or linked runner. Launching the developer pack also requires `--authorize-geoai-dev`. For offline tests, use a separate `test-build` directory with `stage`, `test-sign`, `test-verify` and `test-install`. Checkout staging is for dev-test only. Add `--check-runtime --build-python "$BUILD_PYTHON"` to `test-sign` for the same archive comparison. The fixture key is public.

For dev-test checkout staging, `@deepseek-ai` dependencies declared with `workspace:` use the root copy when available. This keeps the CLI and Host plugins on the same profile reload state and filesystem classes. Other dependencies retain importer-relative resolution.

Use the following commands to check business pack relocation and offline reinstallation.

```sh
python3 -B scripts/gis-pack/business.py round-trip "$PACK_OUT"
python3 -B scripts/gis-pack/matrix.py deploy "$PACK_OUT/fork-host" "$PWD"
python3 -B scripts/gis-pack/matrix.py fork "$PACK_OUT" "$PACK_OUT/fork-host" --browser-module "$PWD/apps/web/node_modules/playwright/index.mjs"
python3 -B scripts/gis-pack/reinstall.py stage "$PACK_OUT/offline-bundle" "$PACK_OUT/fork-host"
python3 -B scripts/gis-pack/reinstall.py run "$PACK_OUT/offline-bundle" "$PACK_OUT/offline-test"
python3 -B scripts/gis-pack/sbom.py "$PACK_OUT" --installation "$PACK_OUT/fork-host"
```

The fork verifier imports each pack into a fresh host deployment and fresh DSH home. A Profile keeps its own Skill overrides under its home directory. The browser smoke loads a local raster through the installed data preview client. Coexistence tests a project Skill override and restoration of the bundled Skill after removal.

Use `matrix.py stock` with a separately deployed stock host. The atomic whitelist includes only packages mounted individually on that host. Other tarballs receive exclusion reasons. Local v3/v5 structural verification reports external HDSL and PackForge interoperability separately.

The offline verifier checks the unified hashes and installs the deployment tarball and Profile archives in a rootless Bubblewrap namespace with loopback-only networking. It uses the referenced Linux platform runtime and fresh package cache directories. The runtime archive includes the production DSH packages and their materialized dependencies. The installer consumes the checked artifacts directly.
