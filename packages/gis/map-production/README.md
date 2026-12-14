# GIS Map Production

`map.produce` renders a single-band GeoTIFF as a fixed 1260 × 840 thematic PNG with an explicit class legend, metric scale bar, title and EPSG label. An optional GeoPackage overlay must use the same projected metre CRS. The tool consumes an explicit schemaVersion 1 visual style and records SHA-256 identities for all inputs and the output.

The first slice owns controlled symbolization and layout only. It does not classify raster values, generalize geometry, or certify legal map compliance.

The required style JSON accepts the schemaVersion 1 output of `map.create_style` with `upperBounds`, `classes` and `noData`. It also accepts the original schemaVersion 1 format with `breaks`, `labels`, `colors` and `noData`. Each class includes its finite upper bound. The final class includes every higher value. Polygon overlays use outlines so the raster colors remain visible. Use local, self-contained files.

Enable the bundled patch with an absolute system Python, QGIS prefix, measured PyQGIS version, trusted workspace roots and resource limits. The backend needs Linux, GDAL, libseccomp and a workspace filesystem supporting `O_TMPFILE`. A completed receipt provides input and output SHA-256 hashes for preview, project association and delivery.
