---
description: "GIS remote sensing workbench composition."
kind: package-bundle
---

# GIS remote sensing

English | [中文](README.zh.md)

## Summary

GIS remote sensing workbench composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Run `dsh --profile gis-remote-sensing --no-open` from your workspace. Set `GIS_WORKSPACE_ROOT` to select a different deployment root.

Read and summarize local raster datasets. Set `GIS_RS_APPROVED_ASSETS` to the JSON table of approved reflectance assets to enable spectral analysis.

[Bundle membership](bundle.json) lists the selected capabilities and Skills. Invoke `/skill-gis-environment-diagnosis` for environment diagnosis.

Select spectral and thematic tools with `gis_set_active_tools`. Configure approved thematic inputs in `GIS_RS_THEMATIC_INPUTS` as a JSON object keyed by catalog plugin ID.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The `gis-remote-sensing` preset selects the available tools and skills.

#### Token effect

Selected schemas and skill descriptions contribute to the prompt.

#### KV Cache effect

Changing the preset can change the reusable prefix.

## Known Limitations and Deferred Work

- The workbench targets Linux. Publishing requires a writable Session.
