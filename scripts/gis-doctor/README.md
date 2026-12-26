# GIS environment doctor

English | [中文](README.zh.md)

## Summary

Use the GIS environment doctor to check whether a Linux host can run the minimum dependencies for a GIS profile. It uses Node built-ins and runs read-only probes against the configured deployment executables. QGIS, GRASS and PySheds version probes use read-only host mounts and temporary filesystems inside Bubblewrap.

## Table of Contents

- [Run diagnostics](#run-diagnostics)
- [Path resolution](#path-resolution)

## Run diagnostics

From the repository root, run either command. Use a profile name from [env-spec.json](env-spec.json) to limit the report.

```sh
node scripts/gis-doctor/cli.mjs --profile all --json
node scripts/gis-doctor/cli.mjs --profile all --human
```

The JSON report uses `schemaVersion: 2`. The `--env-spec` input uses `schemaVersion: 1`. Required checks must return `ok` for a profile to be ready. Missing optional dependencies such as `xpra`, `xpra-html5` and `gdal_translate` return `warn` and mark the profile as degraded. A check with an unavailable prerequisite returns `skip`. Each unresolved check has platform-labeled `remediation` commands. The terminal prints the current platform’s commands. On macOS and Windows, the native-profile commands guide you to a Linux environment. The CLI exits with 0 when all selected profiles are ready, 1 when a required capability is unavailable, and 2 for invalid arguments or input.

The optional `gdal_translate` probe checks the native QGIS worker's executable locations on `/usr/bin:/bin`. A missing executable disables `gdal:cliprasterbyextent`. Manual raster conversion can use other locations on the host PATH.

The terminal report lists `bwrap`, user namespaces and local engines for each profile. JSON includes the same restart guidance under `restart`. Check that the target is ready, finish active work and send one `SIGTERM` to the old `dsh` process. Wait for cleanup and exit. Check `ss -H -lntp` for the old port and investigate any remaining listener before proceeding. Run `dsh --profile <profile>` with the target name. Authenticate in the browser using the new URL and start a fresh session. A running process cannot switch profiles in place.

Set `DSH_FS_READ_ROOTS` to `GIS_WORKSPACE_ROOT` as in the repository launch example to restrict native reads. GIS workbenches disable general shell dispatch. After building, run `node --test scripts/gis-doctor/isolation.test.mjs` to check local `bwrap` write restrictions for Bash and Python, native file access and GIS raster reads. The default `workspace-write` policy allows processes to read host files outside the workspace.

## Path resolution

The [environment specification](env-spec.json) records profile requirements, version ranges and ordered absolute fallbacks. Use `--env-spec <path>` to supply an alternate specification. Use `--config <json>` with a JSON file or inline JSON object to pass deployment values. For example, set `profiles.gis-3d-survey.plugins.gis-3d-web.pythonPath` to the Python executable from that plugin's Cordis config. Each probe checks the profile's settings first, then top-level settings, then the environment variables in the specification. Use normalized absolute paths for all overrides. Failed explicit overrides require correction before retrying.

The JSON report identifies Host Python as `hostPython` and Worker Python as `workerPython`. Set `GIS_HOST_PYTHON` for the sandbox launcher or `GIS_BACKEND_PYTHON` for the default worker that supplies GDAL. The optional `gpuPython` check probes the standalone Linux CPython 3.12 under `GIS_GPU_PYTHON_ROOT`, the same root used during GPU image staging. It reports the interpreter architecture and ABI.

QGIS accepts a binary path or a prefix. A prefix resolves `bin/qgis_process` first, followed by `bin/qgis` if the first file is absent. Schema Clean's PROJ database override selects the file to hash for evidence. The GDAL probe reports OSR's actual search paths. The JSON report records each file's selected path, configuration source, canonical path and SHA-256.

Import `diagnose()` from [index.mjs](index.mjs) to consume structured diagnostics. The minimum checks cover host capabilities. Individual plugins can require additional assets, packages or exact backend versions.
