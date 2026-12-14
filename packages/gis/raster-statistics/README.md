# GIS raster statistics

`raster.band_statistics` reads the full valid population of selected GeoTIFF bands. `raster.zonal_statistics` uses OGR/GEOS intersections between raster pixels and GeoPackage polygons. It reports intersecting valid pixel count, coverage weight, area in square metres, and coverage-weighted sum and mean. Min and max describe valid contributing values. Empty results use null for min, max and mean.

The zonal Tool accepts north-up metre grids and valid 2D polygons with unique string or integer identifiers in the same CRS. It reads stored values with the declared NoData and GDAL masks applied. The report is JSON at a new workspace-relative path, referenced by SHA-256 in the native Session receipt.

The deployment supplies trusted roots, system Python with GDAL, GEOS, NumPy and libseccomp, and bounded source sizes, cells, zones, intersections, report sizes, time and address space. The Linux backend uses private snapshots and exclusive publication. Enable the native tools through a deployment profile and a Session with workspace write access.

The acceptance slice covers GDAL 3.11 on Linux, full-band NoData handling, exact polygon coverage weights, CRS and path refusals, atomic output publication, and one-session band/zonal execution. The worker reports `scienceStatus: EXPLORATORY_ONLY`; it does not provide scientific certification, reprojection, resampling, quantiles, or histogram estimates. GDAL and OGR/GEOS remain the raster and geometry engines. The address-space limit is applied after native library loading and is added to the measured cold-start virtual footprint so normal GDAL/NumPy startup is not rejected by `RLIMIT_AS`.

A package-local `pnpm pack` builds the runtime and its TypeScript declarations before creating the archive.
