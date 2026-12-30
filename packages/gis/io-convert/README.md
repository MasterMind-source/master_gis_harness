---
description: "Convert bounded vector and raster datasets through GDAL or decode GIS formats with approved offline codecs and atomic publication."
kind: package-reference
---

# @deepseek-ai/dsh-gis-io-convert

English | [中文](README.zh.md)

## Summary

Convert supported vector and raster datasets with six fixed GDAL profiles. Complete read-back checks precede exclusive publication of a new directory and its receipt. Unsupported or unrepresentable content is refused. Runtime inventory and public-data tests support development review; production distribution and scientific validation remain unverified.

Decode GIS datasets with explicit scientific selectors and approved offline codecs. Pin a codec snapshot to reuse the same version.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

CSV input must be UTF-8. The worker configures BLAS before loading GDAL and verifies the manifest on import and readback. The GeoPackage layer is `clean`. Confirm EPSG:4326 before import and omit `crs` and `layer`. Web deployments require an approved runtime manifest. If policy blocks conversion, preserve the source and request a prepared spatial GeoPackage.

For a quick import, pass only `composite` with one CSV, XLS or XLSX path in `inputs`, a new `.gpkg` or `.geojson` in `output` and column names in `options` using `longitude` and `latitude` or `wkt`. Use one sheet and WGS84 coordinates. The worker trims fields, removes duplicate rows and rejects mixed geometry types or invalid coordinates. The card gives the reopened EPSG code and counts.

Mount the plugin beside the existing native tools and local subprocess services in a `dsh` composition.

### When to choose it

Choose this package for bounded conversion with explicit source/output identity and strict refusal of unsupported state. Use a separate GIS workflow for reprojection, repair, richer metadata or scientific interpretation.

### Minimal configuration

```yaml
- name: "@deepseek-ai/dsh-gis-io-convert"
  config:
    python: /absolute/runtime/venv/bin/python
    workspaceRoot: /absolute/workspaces
    runtimeManifest: /absolute/deployment/runtime-manifest.json
    maxFileBytes: 268435456
    maxBatchBytes: 268435456
    maxFeatures: 10000
    maxCells: 64000000
    maxOutputBytes: 268435456
    timeoutMs: 30000
```

| Field | Default | Meaning |
|---|---|---|
| `python` | required | Absolute interpreter with the pinned GDAL 3.11.5 Python bindings. |
| `workspaceRoot` | required | Absolute allowed root for authenticated Session working directories. |
| `runtimeManifest` | required | Absolute measured deployment manifest; component/driver drift is refused. |
| `maxFileBytes` | required | Per-file source cap, at most 268435456 bytes. |
| `maxBatchBytes` | required | Aggregate source plus output cap, at most 536870912 bytes. |
| `maxFeatures` | required | Per-item vector cap, at most 10000 features. |
| `maxCells` | required | Per-item raster samples across all bands, at most 64000000. |
| `maxOutputBytes` | required | Output reservation/cap, at most 536870912 bytes. |
| `timeoutMs` | required | Positive integer deadline, at most 180000 ms. |

Every field is explicit; deployment can lower the caps. Staging checks reserve `maxBatchBytes + maxOutputBytes` free bytes. Session cwd must be within `workspaceRoot` and contain no symlink path components. This root restriction and GDAL settings are not an OS sandbox; the deployment owner must isolate untrusted files and restrict the process account.

### Runtime deployment

The package contains the native plugin and two Python source modules, not Python, NumPy, GDAL, PROJ, GEOS or their dynamic dependencies. The tested assembly uses Fedora 43 x86_64 system RPM libraries with an isolated Python environment. Its system prerequisites are inseparable deployment dependencies, not bundled payload. A Python path or version alone does not establish runtime readiness.

Run `lib/runtime.py --output /absolute/deployment/runtime-manifest.json` using the configured interpreter in `-I -B` mode. The inventory and the conversion worker select the same GDAL drivers and use the system Netlib backend when FlexiBLAS supplies it. The Linux inventory requires `/proc/self/maps`, `/usr/bin/rpm` and `/usr/share/proj`. It records interpreter/ELF/osgeo hashes, loaded NumPy extension identity, actual driver capabilities, OS/ABI versions, PROJ resource hashes, RPM NEVRA/source RPM/license declarations and license-text hashes. It copies the measured license texts into a sibling `<manifest-stem>-licenses` directory. Verify with `lib/runtime.py --verify /absolute/deployment/runtime-manifest.json`; each native call repeats identity verification before conversion.

Retain the manifest, copied license texts, exact system package inventory and dependency lock beside the deployment. Reassemble the same compatible packages and paths and verify again after any update. The inventory declares `licenseReview: UNVERIFIED` and `distributionReady: false`. Production distribution requires redistribution approval, including compliance with source and notice obligations and completion of organizational review.

### Supported conversions

| Profile | Source | Output |
|---|---|---|
| `vector_geojson_to_gpkg` | `.geojson` | `.gpkg` |
| `vector_gpkg_to_geojson` | `.gpkg` | `.geojson` |
| `raster_envi_to_gtiff` | `.dat` plus same-stem `.hdr` | `.tif` |
| `raster_gtiff_to_envi` | `.tif` | `.dat` plus `.hdr` |
| `raster_envi_remote_to_gtiff` | Standard ENVI `.dat` and `.hdr` | Raw DN `.tif` and `.envi.json` |
| `vector_shp_to_gpkg` | `.shp`, `.shx`, `.dbf`, `.prj` and optional `.cpg` | `.gpkg` |

Remote import preserves the grid, DN, NoData and masks without setting GDAL scale or offset. The UTF-8 header may be up to 1 MiB. The `envi-metadata/1` companion records its SHA-256, description, band names, reflectance scale factor, wavelengths, units, FWHM, BBL and the fields stored outside GeoTIFF in `fieldsOutsideGeoTiff`. Missing spectral values are null. The receipt binds both files by size and SHA-256. Use the companion for spectral interpretation.

Shapefile import requires the exact ASCII stem as `layer`, a valid projected or geographic CRS, and one actual 2D geometry type. It preserves FIDs, feature geometry, field names and scalar values. DBF widths, decimal formatting and update date are physical source properties. Unmarked DBF text must be ASCII. LDID 87 selects ISO-8859-1. A declared CPG can select UTF-8, GBK, GB18030, CP1252 or ISO-8859-1. Unknown same-stem files, invalid encodings and inconsistent records abort the batch.

All source and output dataset bytes including companions must fit both `maxBatchBytes` and `maxOutputBytes`. Free staging space must cover their sum. Each raster counts width × height × bands. Remote imports use windows of at most 1 MiB, a 32 MiB GDAL cache and one GDAL thread. There is no independent `RLIMIT_AS`. Measure peak memory on full scenes before increasing deployment budgets.

Call `gis_io_convert.batch` with 1–32 items containing unique `id`, `profile`, workspace-relative `input`, unique `outputStem`, and an exact `layer` for vector items only. Also supply a new workspace-relative `outputDir`, `lossPolicy: reject` and `failurePolicy: atomic_batch`. Parent directories must already exist. Arbitrary drivers, command options, CRS assignment and reprojection are unavailable.

The four strict profiles use the following common subset. Vector conversion requires one nonempty layer, explicit WGS84 longitude/latitude CRS, valid 2D geometry and safe scalar attributes with preserved FIDs. GeoJSON foreign members, duplicate keys, coercions, missing properties and unsupported field/container declarations are refused. Raster conversion requires finite north-up transforms, one to 32 bands and Byte/UInt16/Int16/Float32 common samples/NoData. NaN samples are checked byte-for-byte; nonfinite NoData is refused. Unrepresented metadata, custom ENVI dataset descriptions, custom masks, overviews, palettes, unsupported sidecars and active database journals are refused. Only SQLite-verified RTree virtual tables and their three shadow tables are accepted; disguised ancillary business tables are refused. Grayscale drivers can normalize Undefined/Gray interpretation; receipts record source/output `colorInterpretation` for every band, include the `color_interpretation` check and declare `grayscale_interpretation_normalization` only when it occurs. Samples, masks and NoData are unchanged by this display interpretation normalization.

### Decode a format

Call `gis_format_decode` with a Session-relative `input_path`. Supply a `format` such as `netcdf`, `hdf5`, `zarr`, `cog` or `geoparquet` when it cannot be inferred from a recognized suffix or codec selection.

| Field | Selection |
|---|---|
| `variable` | Exact variable name, including its group when needed. |
| `time_slice` | Zero-based index, CF calendar date, zoned ISO timestamp, or inclusive `{ start, end }` with matching endpoint types. Use `none` for an absent axis. |
| `level` | Exact coordinate in source units, zero-based `{ index }`, or `none` for an absent axis. |
| `crs` | CRS authority code such as `EPSG:4326`. Uses the source CRS by default. When source CRS metadata is absent, assigns the supplied CRS. |
| `qa_mask` | An aligned integer `variable` and optional zero-based `band`. Compare raw `accepted_values` or apply `reject_bits`, `bit_mask`, `bit_range: [offset, width]` and `keep_values`. `nodata` and inclusive `valid_range` override QA validity metadata. |
| `target_grid` | `bounds: [xmin, ymin, xmax, ymax]`, `width` and `height` in the output CRS. Defaults to `native`. Raster reprojection requires an explicit target and uses nearest-neighbor sampling. |

The builtin `netcdf`, `hdf5`, `zarr`, `cog` and `geoparquet` decoders run only in the pinned local `gis-oci-sci:v9` OCI image with networking disabled. In multidimensional inputs, unique variables and singleton axes resolve automatically. Multi-variable, multi-time and multi-level inputs require selectors. `AMBIGUOUS_FORMAT_REQUEST` includes bounded variable names, dimensions or coordinate candidates. The bounds of a time range are inclusive, including the entire day for an end date. Explicit multidimensional codec calls still require all five selectors other than `qa_mask`.

`max_decompressed_bytes` defaults to 64 MiB with a 512 MiB maximum. `max_chunks` defaults to 4,096 with a 65,536 maximum. Zarr admission counts the logical chunks and padded decompressed bytes across the store, including sparse chunks. Each chunk is capped at 16 MiB and 256:1 expansion. Zarr directories must contain regular local files and canonical chunk keys. The builtin supports unsharded v2 and v3 numeric arrays with raw, gzip, zlib, Blosc or Zstd chunks. Codecs apply both requested limits while decoding.

NetCDF, HDF5 and Zarr decoders convert X and Y coordinates to source CRS units before deriving a grid from cell centers or projecting points. Projected coordinates accept kilometres, metres, centimetres, millimetres, international feet and US survey feet. Geographic coordinates accept degrees and radians. Missing units default to the source CRS units. Unknown or incompatible units return `UNSUPPORTED_SCIENTIFIC_LAYOUT`. An explicit GDAL geotransform already uses source CRS units.

Builtin results return a `ScientificDecodedArtifact` as `value` and the verified data artifact in `files[0]` with `path`, `size_bytes` and `sha256`. Regular gridded slices return `artifact_kind: geotiff`, `shape: [band, height, width]`, `band_count`, CRS, GDAL-order `geotransform`, bounds and NoData. Time ranges produce bands in source index order. Point or tabular slices return `geoparquet` or `parquet`, `shape: [rows]` and `band_count: 0`. Point tables carry a WKB geometry column and CRS metadata. `value.source_metadata` records the source path, variable, dimensions, selected time indices and coordinates, CF calendar, level, source CRS and QA rule. Supply `output_path` for a filename with the desired extension. `output_dir` publishes the data file beside `result.json`, which contains `value`. NetCDF, HDF5 and Zarr use the filename `decoded`.

COG checks the TIFF tiles, image IFD offsets and overview order. Select one band using `variable` (description or 1-based number) or give ordered 1-based `bands` when the source has multiple bands. Choose `overview: "base"` or a zero-based overview index when overviews exist. An optional QA band uses the selected overview grid. `qa_mask.nodata` replaces the native QA NoData marker and its derived GDAL mask. Independent masks still apply. Supply `target_grid` for nearest-neighbor reprojection. The tiled output is `decoded.tif` under `output_dir`, with source COG layout and selectors under `value.source_metadata`.

GeoParquet reads `geo` metadata from `.parquet` and `.geoparquet` files. Use `variable` to select one geometry column when several exist. `columns` selects attributes, `bbox` filters by intersection in the source CRS, and `crs` sets the output CRS or declares an unknown source CRS. The default GeoParquet output is `decoded.parquet`. `output_format` also accepts `geopackage` or `geojson`, returning the matching artifact kind and file extension. GeoJSON uses WGS 84 longitude and latitude.

Set `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6` in the Host environment to opt built-in scientific decoding into the 6 GiB tier. A trusted caller can also pass `memoryTierGiB` directly to the built-in decoder. The decoder forwards the selected tier to the sandbox. The 6 GiB tier requires `sci` in `L1_OCI` and a full grant from the [sandbox runner](../sandbox-runner/README.md#usage). If capacity is insufficient, the call fails before the worker starts.

Configure `extensions.storeRoot` and `extensions.publicKeyPath` with absolute paths. Omitted fields fall back to `GIS_EXTENSION_STORE_ROOT` and `GIS_EXTENSION_PUBLIC_KEY_PATH`. Keep the pinned Ed25519 public key outside the store. Calls read the current `active.json` unless they supply a frozen `snapshot_id`. An optional `expected_manifest_sha256` pins the exact signed manifest. The tool checks the signature and payload hashes before execution.

Select an approved codec explicitly to override the builtin for a scientific format. Choose a codec by `codec_extension_id` (alias `extension_id`) or an exact signed `capability_tag`. The format tag is the default capability for lookup. Multiple matches return `AMBIGUOUS_CODEC` and ask for an ID or snapshot. Without an explicit format or recognized suffix, the capability tag can supply the format. If a codec ID or snapshot is the only selector, its sole capability tag can supply the format. Pass codec fields in `params` (alias `codec_params`) according to the signed schema. `INVALID_CODEC_PARAMS` reports a bounded list of required field names and their declared primitive types before the codec runs.

Supply either `output_dir` to publish artifacts and `result.json`, or `output_path` to publish exactly one artifact. The parent directory must exist. Publication is atomic and preserves existing destinations. If both fields are omitted, the tool returns the decoded value and artifact digests. Codec results also include the format, extension ID, snapshot ID, manifest SHA-256, image profile and sandbox readback evidence.

-----

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The native executor supplies the authenticated Session, call ID and cancellation signal. The existing local subprocess service launches a fixed isolated Python worker with private HOME/temp/cache, disabled GDAL plugins/VRT and PROJ networking. Descriptor-based source snapshots and source rechecks precede publication. GDAL/OGR performs conversion; independent full feature/WKB/attribute or sample/mask read-back and semantic CRS comparison gate publication. Physical serialization may differ. Receipts also validate counts/hashes/paths, profile/metadata kind, empty losses, QC checks and the exact request/Session/call/runtime identity. Linux `renameat2(RENAME_NOREPLACE)` publishes the complete new directory without replacement. Interruption or unknown process/publication outcomes require inspection of `outputDir/receipt.json` before retry.

| Source | Responsibility |
|---|---|
| [src/index.ts](src/index.ts) | Native registration and reversible lifecycle. |
| [src/schema.ts](src/schema.ts) | Closed model arguments and receipt validation. |
| [src/runner.ts](src/runner.ts) | Authenticated workspace, bounded subprocess and quiescence. |
| [src/backend.py](src/backend.py) | Snapshots, fixed translation, QC and publication. |
| [src/runtime.py](src/runtime.py) | Measured runtime identity and license inventory. |
| [tests/test_backend.py](tests/test_backend.py) | Real GDAL semantic/refusal/public-data tests. |
| [tests/native.test.mjs](tests/native.test.mjs) | Real native services, execution, denial, runtime drift and unload. |
| [test-isolated.py](test-isolated.py) | Isolated Host dependency setup, build, and native execution tests against the packed artifact. |

The receipt identifies every source and generated dataset file by path, role, bytes and SHA256; it records runtime/driver identity, bounded metadata and full-content QC hashes. `receipt.json` is an accompanying manifest and does not recursively hash itself. `scientificValidation` remains `UNVERIFIED`. Tests use synthetic data and unmodified, hashed upstream fixtures with [source and license records](tests/data/public/sources.json); Operational and scientific validation remain unverified. The official GeoJSON point is a CRS-required refusal case; official `byte.tif` exercises both raster profiles.

The built-in decoder table accepts one package-owned handler per format. An approved codec receives `gis.extension.invoke.v1` with `kind: "codec"`, schema-validated `params`, `inputs.source`, `output_dir: "/output"`, and a `decode` object with the format, selectors, limits and staged `input_path`. A codec used in an approval trial also accepts the shared base invocation fields. The runner mounts the verified payload at `/extension` read-only and uses the signed CPU or science profile with networking disabled. The codec returns `{ value, files }` with flat filenames in `/output`. The runner verifies the complete output set before publication.

</details>

-----

<a id="further-exploration"></a>

## Further Exploration

- [Architecture](../../../docs/architecture.md) — native services and composition.
- [Testing](../../../docs/testing.md) — evidence surfaces and snapshots.
- [Subprocess provider](../../subprocess/subprocess-local/README.md) — managed local execution.
- [Public fixture sources](tests/data/public/sources.json) — hashes and license evidence.

-----

<a id="model-experience"></a>

## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The isolated verifier assembles actual native peers under a supplied private host, runs this package’s production tsdown configuration, preserves the separate `lib/types` declarations, and packs the original package manifest. It checks the declared `lib/index.js` payload and byte-identical Python modules, then invokes the four strict profiles through the unpacked entry with real native services. Set `GIS_TEST_SCENES` to the clean fixture directory and `GIS_TEST_READBACK` to a separate empty directory to exercise both imports and retain outputs for [independent checks](tests/readback.py). Use `--offline-modules` for preinstalled external dependencies. Validation-schema helpers remain outside the package payload. `--production-tooling /absolute/private/tooling` can reuse a private tsdown 0.22.2 installation; otherwise the verifier installs that version in the private host. It records dependency versions, payload hashes and each build/test command. Use the same approved GDAL interpreter for Python tests and the host verifier. Keep generated artifacts, runtime inventories, dependency installs and caches outside the source tree. The source package does not launch an application.

</details>

## Workflow execution

The batch worker requests one CPU thread. Before publication, the adapter checks that the staged receipt.json records the same files, digests and checks as the validated worker result.

## Model Experience

### Fixed-profile batch conversion

#### What the model sees

The `gis_io_convert.batch` schema and a bounded JSON receipt with paths, hashes, driver metadata and QC outcomes. Source data is not injected into context. Refusals carry actionable messages; interrupted/unknown outcomes require receipt inspection before retry.

#### Token effect

The schema adds fixed tool-definition tokens. Receipt size grows with items, fields and bands within configured caps; it excludes raw features and pixels. No token reduction is claimed.

#### KV Cache effect

The tool definition is stable for a mounted composition. Each distinct receipt changes subsequent transcript tokens. No KV-cache optimization is implemented.

### Explicit format decode

#### What the model sees

The `gis_format_decode` schema and a bounded result with decoded values, artifact evidence and codec snapshot identity.

#### Token effect

The tool schema adds fixed tokens. Decoded values are bounded by the 1 MiB result limit and deployment output limit.

#### KV Cache effect

Switching the active snapshot leaves the tool definition stable. Returned values and evidence can change transcript tokens.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The following limits apply to the tested runtime and packaging.

- Only Linux `/proc` and filesystem support for exclusive atomic directory publication are tested.
- Only GDAL 3.11.5 and the six fixed profiles are validated; the complete system runtime must be separately deployed and verified.
- Empty/null geometries, empty layers, rich metadata and unsupported types are rejected; scientific validity and operational suitability remain unverified.
- GDAL configuration is not process confinement; OS-level deployment isolation remains necessary for untrusted files.
- Snapshots are checked during reading and before/after publication; root/output paths are checked against pinned descriptors after commit. Arbitrary concurrent OS writers can still rename paths or modify sources after the last check; deployment must exclude concurrent namespace mutation. Detected post-commit changes return `RECOVERY_REQUIRED` and retain results for inspection at the pinned directory and receipt, without blind retry. The guarantee concerns the verified snapshot and cannot freeze sources.
- Runtime redistribution/license approval is unresolved; the package has no production-ready runtime bundle.
- The native packaged execution tests cover registration, tool calls, and disposal with a native Session and execution carrier. LLM conversation replay and public profile launch remain unverified.
- The scientific builtins support rectilinear or affine grids, aligned point coordinates and numeric series. Curvilinear grids, HDF5 external storage and Zarr shards require a supported layout or an approved codec. Custom codecs receive one regular file and can accept archives through their own schema.

<a id="dev-note"></a>
