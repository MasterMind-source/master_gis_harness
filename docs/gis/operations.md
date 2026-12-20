# GIS packs, secure execution and delivery

English | [中文](operations.zh.md)

Use the launcher to compose a local GIS instance from verified packs. The workbench separately authorizes access to data, tool execution and publication.

## Choose and verify packs

The 20 balanced offline `.dspack` archives give each of the 118 local plugins exactly one owning pack. The foundation supplies the common workspace, workflow and runtime services. Domain and extension packs own their plugins. Scenario packs, the full-workbench pack and the cartography compatibility alias reference owning packs directly. Five legacy packs remain available for their respective distributions.

For professional map production, select `gis-pack-cartography-pro`. Add `gis-pack-qgis` for QGIS Studio, Processing and the opt-in Desktop MCP connector. Select `gis-pack-geoai-dev` directly and authorize it separately for GeoAI authoring. The full-workbench composition excludes that developer extension. The two deferred cloud connectors have no offline execution path. See the [pack compiler](../../packages/gis/bundle-manifest/README.md#business-profile-compiler).

Provision the launcher with the signed index, its archives and an independently trusted Ed25519 public key. The launcher verifies the index signature and checks the SHA-256 digests before composing an instance. Install the required local engines or OCI images, then check the selected profile with host diagnostics. Pack verification establishes distribution integrity. The live Session still checks tool and file authorization. See the [launcher setup](../../packages/gis/launcher-core/README.md#host-policy).

## Execute and deliver

Each sandboxed compute call uses a disposable worker under `L1_BWRAP` on supported Linux hosts or network-disabled `L1_OCI` with locally provisioned images. The runner verifies frozen input copies, gives the worker private scratch and output space, and checks staged outputs by readback before an atomic, exclusive publish. GeoPackage inputs use SQLite snapshots that include committed WAL data. Upstream sources and existing destinations are preserved. See the [sandbox runner](../../packages/gis/sandbox-runner/README.md#data-integrity).

The `gis.receipt.v2` artifact lineage record ties the output and verified facts to the producing call. Use `gis.delivery.export` with `bundle-typed-v2` and the recorded producer call IDs for up to eight admitted artifacts in the same source Session. The exporter adds a report and SHA-256 manifest and reads the ZIP back before publishing. Inspect any unknown publication outcome before retrying. Receipt and archive checks establish byte integrity and declared quality checks. Assess domain validity against the source data. See the [delivery contract](../../packages/gis/delivery-export/README.md).

## Pin hot-plug assets

The optional Assets tab imports and activates data-only packs for SVG symbols, compliance rules, dataset profiles and recipes. Import admits declared files only and rejects executable or active content. Activation and rollback publish immutable SHA-256 snapshots. Asset packs contain no executable code.

Pin `assetSnapshotDigest` for the call or workflow. TypeScript validation and Python workers resolve the same snapshot and verify the selected bytes before use. A missing or corrupt pinned snapshot stops the operation. An active-set change affects new requests while existing requests retain their pinned snapshot. See the [asset registry](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot).

## Author a plugin under Host review

`agent-plugin-creation` first checks for an admitted reusable tool. With separate authorization, the Host can scaffold a candidate, trial its declared sandbox I/O without loading candidate code, and audit the exact file tree. Signing requires a passing audit and Host-owned Ed25519 keys. Recheck the signed release and current revocation checkpoint immediately before use. Missing or stale revocation state, invalid signatures and revoked plugin digests, keys or release IDs block verification. The scaffold provides a source fingerprint worker. A passing trial establishes the reviewed I/O behavior. See the [authoring service](../../packages/gis/agent-plugin-creation/README.md).
