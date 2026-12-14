# GIS Terrain Derivatives

`terrain.derive` creates one Float32 slope or aspect GeoTIFF with GDAL Horn. Pass the workspace-relative `dem`, `operation` (`slope` or `aspect`), a new `output` path, and `vertical_unit_to_metre: 1`.

Use a self-contained, single-band DEM with stored metre elevations and a north-up, square-cell projected metre grid. GeoTIFF CRS keys must declare an EPSG definition or match one EPSG definition exactly. The output preserves the grid and CRS. Slope is in degrees. Aspect is the downslope direction measured clockwise from grid north. At flat cells, raster edges or neighborhoods containing NoData, the result is NoData as applicable. The GeoTIFF NoData value is -9999.

Enable the disabled-by-default bundle with system GDAL/NumPy Python, a measured GDAL version, authorized workspace roots and resource limits. The worker uses Linux and libseccomp. The native receipt links the input and output SHA-256 and reports the grid, angular units and readback checks.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.
