# GIS packs, secure execution and delivery

English | [中文](operations.zh.md)

Use the launcher to compose a local GIS instance from verified packs. The workbench separately authorizes access to data, tool execution and publication.

## Choose and verify packs

The 20 balanced offline `.dspack` archives give each of the 118 local plugins exactly one owning pack. The foundation supplies the common workspace, workflow and runtime services. Domain and extension packs own their plugins. Scenario packs, the full-workbench pack and the cartography compatibility alias reference owning packs directly. Five legacy packs remain available for their respective distributions.

For professional map production, select `gis-pack-cartography-pro`. Add `gis-pack-qgis` for QGIS Studio, Processing and the opt-in Desktop MCP connector. The two deferred cloud connectors have no offline execution path. See the [pack compiler](../../packages/gis/bundle-manifest/README.md#business-profile-compiler).

Provision the launcher with the signed index, its archives and an independently trusted Ed25519 public key. The launcher verifies the index signature and checks the SHA-256 digests before composing an instance. Install the required local engines or OCI images, then check the selected profile with host diagnostics. Pack verification establishes distribution integrity. The live Session still checks tool and file authorization. See the [launcher setup](../../packages/gis/launcher-core/README.md#host-policy).

<a id="activate-domain-tools"></a>

## Activate domain tools

The GIS catalog classifies 30 entries as core and 88 as on-demand library entries. The default `gis-core` profile starts with zero of the 88 mounted. [`lib/index.json`](../../lib/index.json) is the single official index for the on-demand entries, their owning packs and the bundled library assets.

Choose a profile or pack that declares the domain you need. The agent can pass canonical tool names to `gis_set_active_tools` to replace its selection. The workbench mounts eligible plugins for that agent and exposes the selected tools on its next model step. An empty selection immediately blocks new calls to those tools. The workbench waits for admitted calls to settle before unloading their plugins.

For GeoAI and extension authoring, select `gis-pack-geoai-dev` directly and grant separate developer authorization. The full-workbench composition excludes developer services. The source profile `gis-dev-authoring` requires `GIS_AUTHORIZE_GEOAI_DEV=1`. GeoAI Python execution also requires a separate review for each run.

## Execute and deliver

Each sandboxed compute call uses a disposable worker under `L1_BWRAP` on supported Linux hosts or network-disabled `L1_OCI` with locally provisioned images. The runner verifies frozen input copies, gives the worker private scratch and output space, and checks staged outputs by readback before an atomic, exclusive publish. GeoPackage inputs use SQLite snapshots that include committed WAL data. Upstream sources and existing destinations are preserved. See the [sandbox runner](../../packages/gis/sandbox-runner/README.md#data-integrity).

Scientific decoding uses a pinned local OCI image with networking and image pulls disabled. Decode NetCDF, HDF5 or Zarr by variable, time and level, and use quality flags to mask unsuitable cells. The same tool reads local cloud-optimized GeoTIFFs (COGs) and GeoParquet. Output format depends on the input and selectors. See the [scientific format reference](../../packages/gis/io-convert/README.md#use-this-package).

Operations that support streaming rasters read and write bounded windows. The runner streams staged files and verifies their digests before publication. Scientific jobs can request 1, 2 or 4 GiB memory tiers with separate private disk scratch. See the [raster runtime](../../packages/gis/raster-runtime/README.md#usage).

For built-in scientific decoding, apply the `scientific-memory-6gib` option by setting `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6` in the Host environment. This tier requires the `sci` image in `L1_OCI`, a workflow budget of at least 6144 MiB when a workflow budget applies, and enough RAM and scratch space. The broker uses a per-user ledger by default. An exclusive grant blocks other jobs in that ledger until it settles. If capacity is insufficient, free it up before retrying the 6 GiB request. See the [profile configuration](../../packages/gis/bundle-manifest/profiles.json) and the [sandbox runner](../../packages/gis/sandbox-runner/README.md#usage).

The `gis.receipt.v2` artifact lineage record ties the output and verified facts to the producing call. Use `gis.delivery.export` with `bundle-typed-v2` and the recorded producer call IDs for up to eight admitted artifacts in the same source Session. The exporter adds a report and SHA-256 manifest and reads the ZIP back before publishing. Inspect any unknown publication outcome before retrying. Receipt and archive checks establish byte integrity and declared quality checks. Assess domain validity against the source data. See the [delivery contract](../../packages/gis/delivery-export/README.md).

For a completed workflow, Host integrations can export an engineering ZIP with verified outputs and a checksum manifest, or a research RO-Crate 1.1 ZIP. The research ZIP packages lightweight charts, tables and reports with JSON-LD metadata and step receipts. It references large imagery and other source datasets by recorded or verified identity. Batch delivery can include per-item summaries in JSON and CSV. Research metadata masks credential fields and absolute local paths. See the [delivery reference](../../packages/gis/delivery-export/README.md#dev-note).

<a id="pin-hot-plug-assets"></a>

## Pin hot-plug assets

The optional Assets tab imports and activates data-only packs for SVG symbols, compliance rules, dataset profiles and recipes. Import admits declared files only and rejects executable or active content. Activation and rollback publish immutable SHA-256 snapshots. Asset packs contain no executable code.

Pin `assetSnapshotDigest` for the call or workflow. TypeScript validation and Python workers resolve the same snapshot and verify the selected bytes before use. A missing or corrupt pinned snapshot stops the operation. An active-set change affects new requests while existing requests retain their pinned snapshot. See the [asset registry](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot).

## Approve and activate extensions

The developer-authorized Host checks for a reusable tool before scaffolding an extension. It can also import an operator or codec bundle for review. The candidate's files are checked and the candidate runs on sample inputs in an offline sandbox. A passing trial and explicit human approval are required to sign and activate the snapshot. See the [authoring guide](../../packages/gis/agent-plugin-creation/README.md).

Approved operators and codecs become available on the next resolution without a workbench restart. Select or roll back a signed snapshot, and pin its identity for a reviewed workflow. The runner rechecks the signature and payload and mounts only the verified payload read-only. Data-only asset packs use their own registry. See [hot-plug assets](#pin-hot-plug-assets) and [QGIS Processing extensions](qgis-studio.md#run-qgis-processing-recipes).
