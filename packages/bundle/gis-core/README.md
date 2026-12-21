---
description: "GIS core workbench composition."
kind: package-bundle
---

# GIS core

English | [中文](README.zh.md)

## Summary

GIS core workbench composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Run `dsh --profile gis-core --no-open` from the authorized workspace. The launch directory is the default deployment root. Set `GIS_WORKSPACE_ROOT` to an absolute, canonical directory to select another root.

Run `node scripts/gis-doctor/cli.mjs --profile gis-core --json` to check backend readiness. Python defaults to `/usr/bin/python3` and can be set with `GIS_BACKEND_PYTHON`. The [Cordis patch](cordis.patch.yml) lists the backend versions, deployment overrides and processing limits.

The workbench targets Linux. Read-only Sessions can use the read tools. Publishing outputs requires a writable Session inside the deployment root.

Place skills in `skills/<name>/SKILL.md` under the Session workspace. Mark user-only skills with `disable-model-invocation: true` and `user-invocable: true`. [Bundle membership](bundle.json) lists the scoped GIS plugins and eligible skills.

The core profile provides local tools for vector and raster work. The Cartography Pro pack provides map production and map compliance tools on demand.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The `gis-core` preset selects the available tools and skills.

#### Token effect

Selected schemas and skill descriptions contribute to the prompt.

#### KV Cache effect

Changing the preset can change the reusable prefix.

## Known Limitations and Deferred Work

- The workbench targets Linux. Publishing requires a writable Session.
