# GIS Terrain Visibility

`terrain.visibility` is a bounded III-A thin adapter around GDAL 3.11 `ViewshedGenerate`.

The first slice supports two explicit operations:

- `viewshed`: writes a new Byte GeoTIFF whose cells are visible (`1`), blocked (`0`) or unknown (`255`).
- `line_of_sight`: writes a new JSON artifact with `visible`, `blocked` or `indeterminate` status.

Inputs are workspace-relative, self-contained single-band GeoTIFFs in a projected metre EPSG CRS. The worker rejects geographic CRS, rotated grids, scale/offset DEMs, unsafe paths, symlinks, output replacement, network access and unbounded resources. The backend is explicit (`gdal_viewshed`); no silent GRASS fallback is used.

The receipt records source/output hashes, grid identity, observer and target ground elevations, curvature/refraction settings, backend version and readback QC. Visibility is a model result over the supplied DEM and assumptions; it is not a real-world safety or propagation guarantee. Scientific validation remains unverified.
