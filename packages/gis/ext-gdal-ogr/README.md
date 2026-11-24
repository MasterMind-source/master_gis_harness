# GIS GDAL/OGR provider adapter

`gis_ext_gdal_ogr.run` is a bounded provider adapter for four fixed algorithms.

- `gdal.info.raster` reads a local raster descriptor.
- `gdal.translate.raster` writes a new GeoTIFF and optionally selects bands.
- `gdal.warp.raster` writes a new GeoTIFF after an explicit EPSG target and resampling choice.
- `ogr.translate.vector` copies one named local vector layer into a new GeoPackage.

The adapter invokes the host's explicitly configured GDAL Python bindings through a managed subprocess. It does not accept arbitrary argv, SQL, expressions, URLs, VFS paths, driver names, or overwrite an existing destination. Outputs are reopened and hashed before publication. Scientific validation remains `UNVERIFIED`.
