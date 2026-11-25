# Shared raster runtime

This internal package contains bounded Python/GDAL descriptor, snapshot, grid-comparison and no-replace publication primitives shared by the raster Plugin packages. It is not a logical GIS Plugin, registers no Cordis entry and exposes no Tools or Services.

`gis-raster-io`, `gis-raster-grid` and `gis-raster-algebra` consume this runtime independently. They do not depend on one another and retain their own Tool contracts, validation policy and package lifecycle.
