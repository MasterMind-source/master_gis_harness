---
description: "GIS terrain and hydrology workbench composition."
kind: "package-reference"
---

# GIS terrain and hydrology

English | [中文](README.zh.md)

Run `dsh web --profile gis-terrain-hydro --no-open` from the authorized workspace. The launch directory is the default deployment root. Set `GIS_WORKSPACE_ROOT` to an absolute, canonical directory to select another root.

Run `node scripts/gis-doctor/cli.mjs --profile gis-terrain-hydro --json` to check backend readiness. Python defaults to `/usr/bin/python3` and can be set with `GIS_BACKEND_PYTHON`. The [Cordis patch](cordis.patch.yml) lists the backend versions, deployment overrides and processing limits.

The workbench targets Linux. Read-only Sessions can use the read tools. Publishing outputs requires a writable Session inside the deployment root.

Place skills in `skills/<name>/SKILL.md` under the Session workspace. Mark user-only skills with `disable-model-invocation: true` and `user-invocable: true`. [Bundle membership](bundle.json) lists the scoped GIS plugins and eligible skills.

The bundled flood tool uses GRASS GIS 8.4.1. PySheds terrain flow and watershed plugins are optional and disabled in this assembly.
