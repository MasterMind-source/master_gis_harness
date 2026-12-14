# GIS Hydro Terrainflow

`hydro.terrainflow` accepts a workspace-relative single-band DEM GeoTIFF, `vertical_unit_to_metre: 1`, and a new workspace-root `output_dir`. Use a north-up, square-cell projected metre grid. GeoTIFF CRS keys must declare an EPSG definition or match one EPSG definition exactly. Configure a Linux Python environment with GDAL bindings, PySheds 0.5, NumPy 2.3.5, and libseccomp. The bounded deployment supports up to 65,536 cells and runs PySheds without JIT compilation.

| File | Values |
|---|---|
| `direction.tif` | N, NE, E, SE, S, SW, W, NW are 64, 128, 1, 2, 4, 8, 16, 32. A terminal on an exposed boundary is 0. NoData is 255. |
| `accumulation.tif` | Integer upstream cell count including the current cell. NoData is 0. |
| `boundary-flags.tif` | Add 1 for a terminal and 2 when the cell or an upstream contributor touches the raster or a NoData boundary. No flag is 0 and NoData is 255. |
| `manifest.json` | Original DEM and member hashes, grid, routing and conditioning settings, backend versions and quality checks. |

The worker fills pits and depressions and resolves flats with a 1000-iteration budget. The Host configures `flatEpsilonMetres` within 0.00000001–0.00001 m. The default is 0.00001 m and the manifest records the applied increment. It preserves the input DEM, vertical declaration and all NoData, invalid-number and internal-mask exclusions. It refuses entirely flat inputs and any unresolved interior flow. Counts are limited to the DEM's valid domain. Boundary flags identify locations with potentially missing upstream coverage.

The bundle is published exclusively as a complete directory. Native receipts bind the manifest and each GeoTIFF to the current Session for Files and project association.
