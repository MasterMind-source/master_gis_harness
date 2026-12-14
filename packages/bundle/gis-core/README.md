---
description: "GIS core workbench composition."
kind: "package-reference"
---

# GIS core

English | [中文](README.zh.md)

Run `dsh web --profile gis-core --no-open` from the authorized workspace. The launch directory is the default deployment root. Set `GIS_WORKSPACE_ROOT` to an absolute, canonical directory to select another root.

Run `node scripts/gis-doctor/cli.mjs --profile gis-core --json` to check backend readiness. Python defaults to `/usr/bin/python3` and can be set with `GIS_BACKEND_PYTHON`. The [Cordis patch](cordis.patch.yml) lists the backend versions, deployment overrides and processing limits.

The workbench targets Linux. Read-only Sessions can use the read tools. Publishing outputs requires a writable Session inside the deployment root.

Place skills in `skills/<name>/SKILL.md` under the Session workspace. Mark user-only skills with `disable-model-invocation: true` and `user-invocable: true`. [Bundle membership](bundle.json) lists the scoped GIS plugins and eligible skills.
