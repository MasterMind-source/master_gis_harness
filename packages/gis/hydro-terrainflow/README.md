---
description: "Audited PySheds D8 flow directions and accumulation from local metre DEMs."
kind: package-bundle
---

# GIS Hydro Terrainflow

English | [中文](README.zh.md)

## Summary

Audited PySheds D8 flow directions and accumulation from local metre DEMs.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`hydro.terrainflow` accepts a workspace-relative single-band DEM GeoTIFF, `vertical_unit_to_metre: 1`, and a new workspace-root `output_dir`. Use a north-up, square-cell projected metre grid. GeoTIFF CRS keys must declare an EPSG definition or match one EPSG definition exactly. Configure a Linux Python environment with GDAL bindings, PySheds 0.5, NumPy 2.3.5, and libseccomp. The bounded deployment supports up to 262,144 cells. The worker disables Numba JIT before loading PySheds.

| File | Values |
|---|---|
| `direction.tif` | N, NE, E, SE, S, SW, W, NW are 64, 128, 1, 2, 4, 8, 16, 32. A terminal on an exposed boundary is 0. NoData is 255. |
| `accumulation.tif` | Integer upstream cell count including the current cell. NoData is 0. |
| `boundary-flags.tif` | Add 1 for a terminal and 2 when the cell or an upstream contributor touches the raster or a NoData boundary. No flag is 0 and NoData is 255. |
| `manifest.json` | Original DEM and member hashes, grid, routing and conditioning settings, backend versions and quality checks. |

The worker fills pits and depressions and resolves flats with a 1000-iteration budget. The Host configures `flatEpsilonMetres` within 0.00000001–0.00001 m. The default is 0.00001 m and the manifest records the applied increment. It preserves the input DEM, vertical declaration and all NoData, invalid-number and internal-mask exclusions. It refuses entirely flat inputs and any unresolved interior flow. Counts are limited to the DEM's valid domain. Boundary flags identify locations with potentially missing upstream coverage.

The bundle is published exclusively as a complete directory. Native receipts bind the manifest and each GeoTIFF to the current Session for Files and project association.

Use filled.tif to audit filling and conditioned.tif to reproduce routing after flat resolution. Both store Float64 metres with NaN for excluded cells. Run the whole domain under a single budget. Allow 64 MiB for output and set maxFileBytes independently. A missing or mismatched PySheds runtime is refused.

## Dev Note

The `gis.receipt.v2` card partitions `potentiallyTruncatedCells` into `edgeCells` on the grid perimeter and `interiorCells` elsewhere. Both counts use bit 2 of the read-back boundary flags and exclude NoData. An interior cell can inherit upstream boundary contact.

## Workflow execution

The terrain worker requests one CPU thread. The adapter validates the digest-bound `gis.receipt.v2` facts against the staged readback before committing the flow bundle.

## Model Experience

### `hydro.terrainflow` receipt

#### What the model sees

A successful `hydro.terrainflow` call returns the manifest, file references, hashes and routing checks.

#### Token effect

Enabling the tool adds a fixed schema. Each call adds a JSON receipt or an error. Raster cells stay in the workspace.

#### KV Cache effect

The request prefix can be reused while the tool list stays fixed. Paths, hashes and checks vary in the appended result. Disabling the tool changes the prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
