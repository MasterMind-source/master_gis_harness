# GIS business pack verification

English | [中文](README.zh.md)

Run `node scripts/gis-pack/tasks.mjs` to validate and list the [task manifests](tasks/). Each JSON file names a v3 business pack (manifest version 5), its profile, model skills, plugin and tool per step, and expected artifacts. The registry requires `kind: "task-manifest"` and `installablePack: false`. These files carry no packages. A matching profile installed from `gis-pack-workbench-all` also works.

Build DSH before packing its release files. Pass an external output directory (`PACK_OUT`) to the pack commands.

The builder writes legacy v3 archives under `packs/` and v3 `gis-composition` archives under `balanced/`. The latter contain the reviewed composition and disjoint plugin tarballs. The foundation also ships shared runtime packages. Scenario, flagship and compatibility alias archives carry pack references. The QGIS archive also carries the QGIS Desktop connector and its workspace MCP dependencies. The GeoAI developer archive includes the Skills declared by its active extensions under `skills/`. Run `python3 -B scripts/gis-pack/business.py verify-balanced "$PACK_OUT"` to check identities, ownership, payloads and the complete SHA-256 index.

Sign that index with `node scripts/gis-pack/sign.mjs sign "$PACK_OUT/balanced" "$PRIVATE_KEY_FILE"`. Verify with `node scripts/gis-pack/sign.mjs verify "$PACK_OUT/balanced" "$TRUSTED_PUBLIC_KEY_FILE"` using an independently trusted Ed25519 public key. The offline `test-sign` mode creates a disposable key pair and publishes only the test public key. This mode checks integrity without authenticating a publisher.

```sh
python3 -B scripts/gis-pack/business.py build "$PACK_OUT"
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
