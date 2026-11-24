# GIS Map Compliance

`map.compliance_check` runs versioned technical map checks against a local PNG, metadata JSON and rule-set JSON. Technical checks can pass or fail. Legal and jurisdictional rules are reported as `UNKNOWN` with `reviewRequired: true` until an authorized expert reviews them.

The tool is a precheck. It does not certify legal compliance or statutory map approval. Inputs and the JSON report are hash-bound to the invoking Session workspace.

When omitted, the fixed baseline uses value classes ≤ 1.5, (1.5, 2.5], > 2.5 and NoData. A style JSON must be a plain object with schemaVersion 1, 1–3 increasing upperBounds, 2–4 classes, and a noData class; labels and colors are validated before rendering. The GeoPackage must use a projected EPSG coordinate system with metre units and contain valid 2D polygons or multipolygons. Only local, self-contained inputs are supported.

Enable the bundled patch with an absolute system Python, QGIS prefix, measured PyQGIS version, trusted workspace roots and resource limits. The backend needs Linux, GDAL, libseccomp and a workspace filesystem supporting `O_TMPFILE`. A completed receipt provides input and output SHA-256 hashes for preview, project association and delivery.
