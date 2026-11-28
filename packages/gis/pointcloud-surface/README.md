# `@deepseek-ai/dsh-gis-pointcloud-surface`

The first delivery slice owns `pointcloud.surface` with one fixed operation: `dsm`.
It runs PDAL 2.9.3 `writers.gdal` with `output_type=max`, `window_size=0`, an explicit
grid, radius, projected metre CRS and GeoTIFF NoData value. It reads LAS/LAZ from the
authorized Session workspace, publishes a new GeoTIFF without overwriting, and returns
a read-back receipt with hashes and grid metadata.

DTM and CHM are intentionally not enabled in version 0.1.0. Scientific validity,
canopy interpretation, ground classification quality and Windows support remain
`UNVERIFIED`/`NOT_RUN`.
