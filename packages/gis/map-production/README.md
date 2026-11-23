# GIS Map Production

`map.produce` renders a single-band GeoTIFF as a fixed 1260 × 840 thematic PNG with an explicit class legend, metric scale bar, title and EPSG label. An optional GeoPackage overlay must use the same projected metre CRS. The tool consumes an explicit schemaVersion 1 visual style and records SHA-256 identities for all inputs and the output.

The first slice owns controlled symbolization and layout only. It does not classify raster values, generalize geometry, or certify legal map compliance.

When omitted, the fixed baseline uses value classes ≤ 1.5, (1.5, 2.5], > 2.5 and NoData. A style JSON must be a plain object with schemaVersion 1, 1–3 increasing upperBounds, 2–4 classes, and a noData class; labels and colors are validated before rendering. The GeoPackage must use a projected EPSG coordinate system with metre units and contain valid 2D polygons or multipolygons. Only local, self-contained inputs are supported.

Enable the bundled patch with an absolute system Python, QGIS prefix, measured PyQGIS version, trusted workspace roots and resource limits. The backend needs Linux, GDAL, libseccomp and a workspace filesystem supporting `O_TMPFILE`. A completed receipt provides input and output SHA-256 hashes for preview, project association and delivery.
