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

The JSON report uses schema version 1. Required checks must return `ok` for a profile to be ready. An optional failure returns `warn`. A check with an unavailable prerequisite returns `skip`. The CLI exits with 0 when all selected profiles are ready, 1 when a required capability is unavailable, and 2 for invalid arguments or input.

## Path resolution

The [environment specification](env-spec.json) records profile requirements, version ranges and ordered absolute fallbacks. Use `--env-spec <path>` to supply an alternate specification. Use `--config <json>` with a JSON file or inline JSON object to pass deployment values. For example, set `profiles.gis-3d-survey.plugins.gis-3d-web.pythonPath` to the Python executable from that plugin's Cordis config. Each probe checks the profile's settings first, then top-level settings, then the environment variables in the specification. Use normalized absolute paths for all overrides. Failed explicit overrides require correction before retrying.

QGIS accepts a binary path or a prefix. A prefix resolves `bin/qgis_process` first, followed by `bin/qgis` if the first file is absent. Schema Clean's PROJ database override selects the file to hash for evidence. The GDAL probe reports OSR's actual search paths. The JSON report records each file's selected path, configuration source, canonical path and SHA-256.

Import `diagnose()` from [index.mjs](index.mjs) to consume structured diagnostics. The minimum checks cover host capabilities. Individual plugins can require additional assets, packages or exact backend versions.
