# GIS Map Layout

`map.export_layout` writes a 1260 × 840 PNG with the zonal mean, class legend, metric scale bar, band and EPSG label. Provide a workspace-relative GeoPackage and its `raster.zonal_statistics` JSON, the same layer and zone ID field, an included band and a new PNG filename. The tool verifies the dataset hash and exact zone IDs before rendering.

When omitted, the fixed baseline uses value classes ≤ 1.5, (1.5, 2.5], > 2.5 and NoData. A style JSON must be a plain object with schemaVersion 1, 1–3 increasing upperBounds, 2–4 classes, and a noData class; labels and colors are validated before rendering. The GeoPackage must use a projected EPSG coordinate system with metre units and contain valid 2D polygons or multipolygons. Only local, self-contained inputs are supported.

Enable the bundled patch with an absolute system Python, QGIS prefix, measured PyQGIS version, trusted workspace roots and resource limits. The backend needs Linux, GDAL, libseccomp and a workspace filesystem supporting `O_TMPFILE`. A completed receipt provides input and output SHA-256 hashes for preview, project association and delivery.
