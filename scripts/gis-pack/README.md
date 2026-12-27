# GIS business pack verification

English | [中文](README.zh.md)

Run `node scripts/gis-pack/tasks.mjs` to validate and list the [task manifests](tasks/). Each JSON file names a v3 business pack (manifest version 5), its profile, model skills, plugin and tool per step, and expected artifacts. The registry requires `kind: "task-manifest"` and `installablePack: false`. These files carry no packages. A matching profile installed from `gis-pack-workbench-all` also works.

Run `pnpm run build --serial` before packing. The build replaces top-level JavaScript in GIS packages that publish `lib/*.js` and preserves `lib/types/`. The pack builder skips package scripts and archives the files already on disk. Set `GIS_EXPERIMENTS_DIR` to an external build area and create an empty `PACK_OUT` directory under its `m4` subdirectory.

The builder writes legacy v3 archives under `packs/` and v3 `gis-composition` archives under `balanced/`. The latter contain the reviewed composition and disjoint plugin tarballs. The foundation also ships shared runtime packages. Scenario, flagship and compatibility alias archives carry pack references. The QGIS archive also carries the QGIS Desktop connector and its workspace MCP dependencies. The GeoAI developer archive includes the Skills declared by its active extensions under `skills/`. Run `python3 -B scripts/gis-pack/business.py verify-balanced "$PACK_OUT"` to check identities, ownership, payloads and the complete SHA-256 index.

Run these commands at the repository root on a trusted build host. Choose separate unused absolute paths for `GIS_LAUNCHER_TRUSTED_DIR` and `STAGE`. Use a new offline `PRIVATE_KEY_FILE` outside the distribution and runtime. Reserve `STORE` for the installing account. Run `release-build` once per publisher key and retain the resulting launcher and key for later releases. Distribute the read-only launcher separately and supply its printed digest to the desktop compiler as `GIS_LAUNCHER_BUILD_SHA256`.

```sh
python3 -B scripts/gis-pack/business.py build "$PACK_OUT"
node scripts/gis-pack/sign.mjs release-build "$GIS_LAUNCHER_TRUSTED_DIR" "$PRIVATE_KEY_FILE"
tool="$GIS_LAUNCHER_TRUSTED_DIR/scripts/gis-pack/sign.mjs"
node "$tool" stage "$PWD" "$PACK_OUT/balanced" "$STAGE"
node "$tool" sign "$STAGE" "$PRIVATE_KEY_FILE"
node "$tool" verify "$STAGE"
node "$tool" install "$STAGE" "$STORE"
```

`stage` excludes the GeoAI developer pack and authoring plugin by default. Append `--include-dev` to the staging command to include them. The developer payload includes the authoring profile and an offline trial runner built by `pnpm run build`. Staging reads the prebuilt runner without executing checkout tools and refuses a missing, empty or linked bundle. For GIS packages with declared library files, staging follows the entry modules’ static sibling imports to exclude stale chunks. Launch requires a separate grant. On the installation host, run `verify` and `install` with the separately obtained launcher. Save the absolute path printed by the installer in [policy.directory](../../packages/gis/launcher-core/README.md#host-policy). For offline tests use a separate `test-build` directory with `stage`, `test-sign`, `test-verify` and `test-install`. The public fixture key is for testing only.

Append `--check-runtime` to `sign` or `test-sign` to compare the runtime files in each package archive with the staged copies under `runtime/packages`. For materialized MCP dependencies, the verifier searches `node_modules` from the importing package up to the runtime root. The signer uses its own Python verifier and reads staged code as bytes. A difference reports the package and file and stops signing. The installer checks composition and ownership after authenticating the release.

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
