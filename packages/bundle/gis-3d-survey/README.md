---
description: "GIS 3D survey workbench composition."
kind: package-bundle
---

# GIS 3D survey

English | [中文](README.zh.md)

## Summary

GIS 3D survey workbench composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Run `dsh --profile gis-3d-survey --no-open` from your workspace. Set `GIS_WORKSPACE_ROOT` to select a different deployment root.

Convert approved static meshes on a CPU. Set GIS_3D_DATASETS and GIS_3D_FRAMES to deployment-approved JSON tables. Set `GIS_3D_WEB_INPUTS` to the JSON table of approved GLB inputs to enable Web viewer export.

[Bundle membership](bundle.json) lists the selected capabilities and Skills. Invoke `/skill-gis-environment-diagnosis` for environment diagnosis.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The `gis-3d-survey` preset selects the available tools and skills.

#### Token effect

Selected schemas and skill descriptions contribute to the prompt.

#### KV Cache effect

Changing the preset can change the reusable prefix.

## Known Limitations and Deferred Work

- The workbench targets Linux. Publishing requires a writable Session.
