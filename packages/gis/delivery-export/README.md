# GIS delivery export

`gis.delivery.export` packages one completed, recorded GeoPackage or `map.export_layout` PNG from the invoking Session. It queries the registered `gis.provenance.query` Tool for the exact call and output, requires `COMPLETED`, `RECORDED_IDENTITY_MATCH`, a current `HASH_MATCH`, and re-reads the bounded source bytes before creating a ZIP. For GeoPackages, `validationCallId` can include the recorded summary of a completed `dataset.schema_validate` call bound to the same path and SHA-256. Omit this argument for PNGs.

The ZIP contains `manifest.json` and one payload at a fixed member path, `data/source.gpkg` (`application/geopackage+sqlite3`) or `map/map.png` (`image/png`). The manifest records the member path, media type, and a small allowlist of producer version and QC fields. Archive and source SHA-256 values are returned in the Tool result. Archive readback checks the payload SHA-256 and the ZIP member CRCs. These checks establish byte integrity only.

The Tool uses Native Cordis `tools`, `workspaceFiles`, `fs`, `sandboxPolicy`, and `LocalSubprocessRuntime`. The Session must have write permission for its workspace. Configure an absolute Python executable and workspace root, a source cap from 1 byte to 64 MiB, and a timeout from 1 to 30000 ms. The package patch inserts the entry disabled by default; the host must register `gis-provenance-evidence` first.

`path` and `output` are Session-relative. The source must be a regular `.gpkg` or `.png`. The output must be a new `.zip` leaf in that Session. Symlinks, traversal, GeoPackage SQLite sidecars, modified or unrecorded sources, and existing targets are refused. The PNG check covers the signature and IHDR, including its CRC, and accepts dimensions up to 16,384 pixels per axis and 67,108,864 pixels total. Output creation uses a private synced staging file and atomic no-overwrite publication. The local worker uses Python's standard-library `zipfile`.

For a complete thematic delivery, provide both `statisticsCallId` and `styleCallId` with the map call. The exporter verifies the exact recorded zonal statistics and style results in the current Session, matches their paths and SHA-256 hashes to the map inputs, and checks that both the map and statistics used the same GeoPackage. The ZIP adds `data/zones.gpkg`, `data/zonal-statistics.json` and `map/style.json`. Each member records its verified source in the manifest. The configured source byte limit applies to the combined payload.

A hash-matched PNG from `map.produce` can be delivered by its recorded call ID. The optional thematic companion mode still requires both the statistics and the style call IDs.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.
