# gis-project-session historical development evidence

For current verification commands, see [Verification](README.md#verification).

Source implementation: five native Tools (`project.create`, `project.query`, `project.update`, `project.session`, `project.associate`); native Workspace identity and membership; bounded Session/file revalidation; one durable storage-domain metadata projection. No Session creation, replay, job start, QGIS dependency, other Plugin implementation, or frozen API edits.

## A/B/C record

A — technical route is an existing native Workspace plus existing Session persistence, explicit deployment grants, local workspace-files and a private bounded metadata domain. The implementation exercises only the actual named native services. No GIS computation is in scope.

B — standalone strict TypeScript compilation, runtime build and npm pack succeed. Native integration launches a real Loader composition in seven separate Node processes (including external Session detachment and recovery) with persistent JSONL Sessions and JSON storage. The test associates two source Sessions and verifies persisted metadata, calls/results, QGS/QGZ paths, file removal/replacement, unverified hash, stale opaque version, authorization, traversal, symlink, optimistic update conflict, cancellation, corrupt-store failure, plugin disposal and re-registration. It compares the Session event log before/after to prove no duplicate history or Tool replay.

C — the packed artifact is loaded by the real native Loader, registers all five Tools and executes authorized calls against native Session/Workspace/storage services. Main reran this scenario and the repository-discovered Vitest entry (2 tests passed). Final independent native Acceptance Gate evidence is archived by Main outside the task root before integration. This scoped C does not claim a production UI/profile or cross-Plugin integration. Root checks are not globally green: product-use and Cordis checks identify pre-existing GIS package issues; dependency/locale checks are blocked by incomplete shared dependency links; package metadata passes. Only this package's importer, source alias, Host reference and maintained optional product policy are added.

## Commands recorded during the historical run

The verification script preserves each run's stdout, stderr, exact argv, exit code, package peer versions, artifact hash, source hashes and cleanup state in `project-session-results.json`. It creates a task-local copy, symlinks read-only Host dependencies, builds, compiles, packs, extracts and tests the packed artifact; it never installs packages or writes Host peer files.

```sh
/usr/bin/python3 packages/gis/project-session/scripts/verify.py --host /home/master/data/workspace/master_gis/master_gis_harness --output /tmp/gis-126ed28dbbb2477d9df6a965b1a23542-wl9p99n5/output/project-session-dev02/verify
GIS_PROJECT_HOST=/home/master/data/workspace/master_gis/master_gis_harness GIS_PROJECT_OUTPUT=/tmp/gis-126ed28dbbb2477d9df6a965b1a23542-wl9p99n5/output/project-session-dev02/pytest /usr/bin/python3 -m pytest packages/gis/project-session/tests/test_contract.py -q -p no:cacheprovider
```

Main's repeated native verification passed using read-only Host artifacts at revision `1a5acff3edd59b64dc993e12cbbc04cdee5b3b75`. The new `tests/native.spec.ts` is discovered by the maintained repository Vitest configuration; its packed subprocess scenario does not provide in-process source coverage, so full repository coverage thresholds remain unverified. Pytest was not runnable: `/usr/bin/python3` has no `pytest` module. No substitute interpreter, install or shared environment change was made. `tests/native.test.mjs` is the independent runnable verification invoked by the first command. Linux only. No Windows, full production profile or scientific evidence is claimed. Main's final native Acceptance and integration receipts, rather than this document, are authoritative for those later steps.

## Boundaries requiring Main review

Trusted roots must not be concurrently replaced by an adversarial local process; path checks are revalidated around file operations but do not offer `openat` descriptor isolation. Multiple Host processes writing the same project domain are unsupported; deploy one Host writer. Cancellation after an atomic storage commit can have a durable outcome despite cancellation; query before retry. Native Workspace and Session creation remain deployment-owned. Existing Session/tool output schemas do not share a universal DatasetRef/ArtifactRef schema, so association accepts explicit JSON pointers into one unique original successful Tool result and identifies a file only when that object has a path. Missing hashes remain UNVERIFIED.

Task source baseline: `f49493ce1588bee1bb4b8639d0542d73a8893db3`. Tests and package artifact live under task-owned output. Temporary verifier packages were removed by their `TemporaryDirectory` owner. No service or child process remains. Workers deliver unstaged changes; Main reviews and commits the candidate before final revision-bound acceptance. External native detachment now yields `detached` instead of failing the whole query, and reattachment restores access. Association of the same original call/pointer can refresh the recorded reference without consuming another association slot.
