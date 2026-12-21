---
description: "Audited static connected water-level terrain scenario from metre DEMs."
kind: package-bundle
---

# GIS Hydro Flood

English | [中文](README.zh.md)

## Summary

Audited static connected water-level terrain scenario from metre DEMs.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`hydro.flood_scenario` runs the pinned GRASS GIS `r.lake` static connected water-level scenario on a workspace-relative metre DEM. It starts from one exact pixel-centre seed, uses eight-neighbour connectivity, preserves the DEM valid mask and publishes a wet mask, relative terrain depth, manifest and QC report.

The scenario describes terrain connectivity below a declared static water level. It carries explicit limits for the DEM vertical datum, boundary truncation, NoData barriers and quantization. It does not model runoff, flow routing, velocity, duration, peak discharge, flood probability or hydrodynamics.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.

Use a north-up projected metre grid with square pixels and at most 16,777,216 cells. The terrain profile allows 128 MiB each for input and combined output, 2 GiB of worker memory and 180 seconds per call. Use unscaled metre elevations and a named vertical datum that agrees with embedded datum metadata when present. The worker checks every published raster cell against an independent eight-neighbour traversal and the level-minus-elevation depth. The `gis.receipt.v2` facts bind to the SHA-256 of the relative-depth GeoTIFF.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `hydro.flood_scenario`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
