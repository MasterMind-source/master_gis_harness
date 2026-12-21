---
description: "GIS terrain and hydrology workbench composition."
kind: package-bundle
---

# GIS terrain and hydrology

English | [中文](README.zh.md)

## Summary

GIS terrain and hydrology workbench composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Run `dsh --profile gis-terrain-hydro --no-open` from the authorized workspace. The launch directory is the default deployment root. Set `GIS_WORKSPACE_ROOT` to an absolute, canonical directory to select another root.

Run `node scripts/gis-doctor/cli.mjs --profile gis-terrain-hydro --json` to check backend readiness. Python defaults to `/usr/bin/python3` and can be set with `GIS_BACKEND_PYTHON`. The [Cordis patch](cordis.patch.yml) lists the backend versions, deployment overrides and processing limits.

The workbench targets Linux. Read-only Sessions can use the read tools. Publishing outputs requires a writable Session inside the deployment root.

Place skills in `skills/<name>/SKILL.md` under the Session workspace. Mark user-only skills with `disable-model-invocation: true` and `user-invocable: true`. [Bundle membership](bundle.json) lists the scoped GIS plugins and eligible skills.

Select terrain, hydrology and cartography tools with `gis_set_active_tools`. The flood tool uses GRASS GIS 8.4.1. Terrain flow and watershed tools require PySheds.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The `gis-terrain-hydro` preset selects the available tools and skills.

#### Token effect

Selected schemas and skill descriptions contribute to the prompt.

#### KV Cache effect

Changing the preset can change the reusable prefix.

## Known Limitations and Deferred Work

- The workbench targets Linux. Publishing requires a writable Session.
