# GIS delivery export

`gis.delivery.export` packages one completed, recorded GeoPackage artifact from the invoking Session. It queries the registered `gis.provenance.query` Tool for the exact call and output, requires `COMPLETED`, `RECORDED_IDENTITY_MATCH`, a current `HASH_MATCH`, and re-reads the bounded source bytes before creating a ZIP. Optional `validationCallId` includes only the recorded summary of a completed `dataset.schema_validate` call bound to the same path and SHA-256.

The ZIP contains `data/source.gpkg` and `manifest.json`. The manifest carries a small allowlist of producer version and QC fields; it contains no Session event history, credentials, or host-absolute paths. Archive and source SHA-256 values are returned in the Tool result. These checks establish byte integrity only, not professional or scientific validity.

The Tool uses Native Cordis `tools`, `workspaceFiles`, `fs`, `sandboxPolicy`, and `LocalSubprocessRuntime`. The Session must have write permission for its workspace. Configure an absolute Python executable and workspace root, a source cap from 1 byte to 64 MiB, and a timeout from 1 to 30000 ms. The package patch inserts the entry disabled by default; the host must register `gis-provenance-evidence` first.

`path` and `output` are Session-relative. The source must be a regular recorded `.gpkg`; the output must be a new `.zip` leaf in that Session. Symlinks, traversal, SQLite sidecars, modified or unrecorded sources, and existing targets are refused. Output creation uses a private synced staging file and atomic no-overwrite publication. The local worker uses Python's standard-library `zipfile`; no GIS algorithm or external archive dependency is included.

Current scope is one source file, one ZIP, bounded producer claims, and optional recorded schema-validation summary. Dependency discovery, QGZ closure, redaction profiles, general multi-file deliveries, and independent professional QC are not implemented.
