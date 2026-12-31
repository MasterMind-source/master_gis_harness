---
description: "Render local GeoTIFFs as fixed maps or multilingual thematic PNGs with an optional QA mask."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-production

English | [中文](README.zh.md)

## Summary

Enable the bundled entry to export a single-band GeoTIFF and a local JSON style as a PNG. The unified tool also exports styled multi-layer layouts and atlases. Choose the fixed layout for v1 styles or a metric paper size for v2. The tool verifies the image and records SHA-256 hashes of each input and the published file.

## Table of Contents

- [Use this package](#use-this-package)
- [Publication and recovery](#publication-and-recovery)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

For a printable offline atlas, pass only `composite` with two single-layer WGS84 GeoPackages or GeoJSON files in `inputs`, a new `.html` in `output` and `columns`, `rows` and two `titles` in `options`. Up to 64 sheets show matching extents, linked zoom, reset and clickable attributes. The file embeds SVG and JavaScript. The card reports sheets, periods and features.

Enable `gis-map-production` with a writable Session under host `trustedRoots`. Configure absolute Linux worker paths for `python` and `qgisPrefix` even on Windows. Supply the exact `qgisVersion`, `maxFileBytes`, `maxOutputBytes`, `memoryBytes`, `timeoutMs` and the reserved `maxZones`. The worker requires PyQGIS, GDAL and libseccomp. For v2 add NumPy, Pillow, fontTools and a font under `/usr/share/fonts` covering every label.

Pass `raster`, `style`, `title` and an unused `output` path in the workspace. Use a self-contained .tif in a local projected EPSG metre CRS other than 3857. The style file stands alone. No other GIS plugin must be loaded.

### Fixed layout

Omit `layoutVersion` for a 1260 × 840 map of up to four million source pixels. Use a single-line title of up to 80 characters and legend labels of up to 40 characters. Both accept printable Unicode and require covering fonts in the PyQGIS runtime. Use literal text without QGIS template expressions. Use a root-level ASCII `.png` filename. Optional `overlay` and `overlayLayer` identify a same-CRS GeoPackage layer with a printable ASCII name without `|`. Polygon outlines preserve raster colors.

A `schemaVersion: 1` style pairs `upperBounds` with `classes`, or supplies `breaks`, `labels` and `colors`. Both forms require `noData`. Set `locale` to `zh-CN` for the fixed legend heading and footer in Chinese. The default is `en`. Each finite upper bound belongs to the lower class.

For the parcel-map scenario, load `copyStarterDataset(workspaceRoot)` from the installed map-production package's `lib/copy-starter.js`. Pass the absolute path of a real workspace your application has authorized for writes. The helper creates `parcel-map-starter` and returns its absolute path. An optional second argument selects another ASCII child name. Existing files, directories and symbolic links are refused.

The signed starter directory contains `entrances.gpkg`, `flood.gpkg`, `dem.tif` and `dem-style.json`. The spatial data use EPSG:32654. Buffer the entrances by 50 m with dissolve disabled, intersect with the flood zone, then render the intersection over the DEM with `map.produce`. Pass the intersection and PNG producer call IDs to `gis.delivery.export` in `bundle-mixed-v1` mode. Start the new `.zip` filename with an ASCII letter and use only ASCII letters, digits, underscores or hyphens in the stem.

### Thematic layout

Set `layoutVersion: 2` and supply integer `widthMm` (180–420), `heightMm` (140–420) and `dpi` (96–300). The page can span up to 4800 pixels per side and 16 million pixels overall. A 297 × 210 mm page at 300 dpi yields 3508 × 2480 pixels. Unicode titles, optional `subtitle`, legend `unit` and .png paths in existing subdirectories are supported. The page shows a WGS84 graticule, grid north, a metric scale and the EPSG code.

Provide a `schemaVersion: 2` style with 1–7 increasing `upperBounds`, one more ordered `classes` entry than thresholds, a distinct positive UInt16 value per class in `classCodes`, and `noData`. Each swatch carries a `label` and a distinct `#RRGGBB` color. Prefer verified integer codes (`rasterMode: codes`, the default). For continuous `values`, each interval includes its lower threshold and excludes its upper threshold. The last class includes all values at or above the final threshold.

Use a north-up, unrotated raster with at most eight million pixels. NoData is transparent with a white legend swatch. An aligned `qaRaster` paints 1 as gray (`#888888`, reserved with the label `质量异常`) even over NoData. Zero and masked cells leave the base unchanged. Class counts describe the source before the overlay.

### Unified cartography

Enable `cartography: true` to load the layout and atlas pipeline and add `map.produce_cartography`. Bind ordered local GeoPackage, GeoJSON and GeoTIFF layers. Supply a `layout`, an `atlas`, or both, and a new `runs/name` directory. On Linux, the Host creates `runs/` if needed. Created parent directories can remain after a failed job. A layout produces PNG and a portable multi-frame QPT. A coverage atlas supports PNG, TIFF, GeoTIFF, PDF, SVG and GeoPDF according to the configured GDAL driver's capabilities. Use closed GeoPackages with no active transaction sidecars. Planning and export verify the same input bytes.

Use `styles` for vector and raster renderers and optional QML on individual layer bindings. Declarative styles export reusable QML and a shared SLD. Point SVGs resolve through the asset registry at `registryRoot` or the built-in catalog. Supply `assetSnapshotDigest` to reproduce a registry selection. A workflow's pinned digest also applies to interactive symbol selection within that workflow.

For a field-driven vector choropleth, bind a `kind: "graduated"` style to the layer ID and its numeric `field`. Omit `values` to read observations from the frozen source. Set `k` (1–12) and supply `symbols` with one symbol per requested class. Use `method: "quantile"` or `"equal"` for computed breaks. Use `"manual"` with `breaks` containing `k + 1` finite, strictly increasing boundaries that cover the observed values outside NoData. Supplied `values` also support Jenks and standard deviation. Standalone `map.styling.export` requires concrete `values` for computed breaks or explicit `breaks` for manual classes.

If the source field contains NULLs, the default field-driven style adds a gray `No data` legend entry. Customize it with `noDataLabel` or `noDataColor` (`#RRGGBB`). The rule matches NULL using QML `IS NULL` and SLD `PropertyIsNull`. For styles that read a source field, `production.json` and the receipt manifest record `classifications` with `layerId`, `field`, `method`, `breaks`, `classCounts`, `validCount`, `nullCount` and `nodataCount`.

To render a global `EPSG:4326` vector layer, set the first `layout.frames` entry to `role: "primary"` and `crs: "EPSG:8857"` (WGS 84 / Equal Earth Greenwich). Give its `extent` in metres, for example `[-17500000, -8600000, 17500000, 8600000]`. The layout renders the layer in that frame CRS and uses kilometres for the requested `layout.scaleBar`. Reserve space for the full legend, including the NULL entry.

For registry XML, set a layer’s `styleAsset` to a QML reference, use `layoutTemplate` in place of `layout`, or set `atlasTemplate` alongside `atlas`. References accept `assetId` or `asset_id`, optional `version`, and optional `snapshotDigest` or `snapshot_id`. Print templates bind the ordered production layers to each map frame. Atlas templates use one page with map frames named `main` and `index`. A requested page name uses a label named `nameFrame`. The atlas spec supplies coverage, frame placement, scale and page dimensions. `production.json` records each applied asset and digest in `boundAssets`.

Supply label fields or rules with optional fonts and halos, or use the labeling tool's portable QML. PyQGIS places labels jointly in each map frame. The print export checks placed label footprints and CJK glyph coverage before publishing. It also emits labeling QML for the participating vector layers.

For a click-back tweak, bind the Studio layer snapshot as `snapshot` and pass the exact selection `{ revision, layerId, dataDigest, fid, fids? }` in `tweaks` with the logical layer ID as `target`. Choose `mode: feature` to replace selected feature styles or `mode: layer` for the whole target layer. The worker verifies the frozen source digest and requires each selected FID to exist. Use an unchanged, checkpointed source with the Studio sublayer and CRS. Native tweak QML records the applied renderer, while declarative SLD records the base styles.

The tool publishes the entire directory atomically after native readback and records ordered file hashes and `gis.receipt.v2` facts in the result. The combined output fits `maxOutputBytes`. The receipt binds the selection to the supplied Studio revision and frozen data.

Visual QA checks the print PNG and every atlas page. Sampling determines which previews are retained. Set `atlasQaPolicy.mode` to `smart` (default) for the first, middle and last pages or `even` for evenly spaced pages. Both modes respect `atlasQaPolicy.maxPages` (1–24, default 3). The `all` mode retains every preview and rejects jobs above 24 pages or 128 KiB for QA previews and the production manifest combined. The manifest records coverage, per-page metrics and preview hashes. Set `visualQa.maxRounds` to 1–3 (default 3). An edge hit permits 1 mm and then 2 mm of padding per side on declarative pages within the export size limits. The receipt records each round's PNG digest, background fraction, border contact, luminance contrast and actual label overlap. The production manifest and step receipt metadata retain the selected artifact, stop reason and clipped edges. Checkpoint facts contain numeric measurements and a pass flag. QA passes at up to 99.5% background, zero border contact, contrast of at least 1.5 and zero overlap. The first pass or first non-improving round ends the baseline run. With `semanticQa.enabled`, the Host may authorize one image critique and one single-page revision. The baseline rounds and selected preview remain in `visualQa`. When `selectedBundle` is `candidate`, `candidateEvidence` identifies the published PNG, its measurements and the complete file list. Other style and layout changes require approval.

Image review is off by default. Configure the [launcher policy](../launcher-core/README.md#host-policy) before requesting it. The Host flushes the prepared request and attachment reference to the Session before dispatch. A separate `map/semantic-qa` result stores the untrusted text. The manifest exposes its `semanticCritiqueSha256` digest. Retries for the same Session and output directory share one critique and one candidate while the plugin is loaded.

For end-to-end comparisons, the test Host can set `GIS_E2E_MAP_CAPTURE=1` with a private, Host-owned `TMPDIR`. For declarative layouts, the logged review request pairs the existing item UUIDs with fixed component roles and font adjustment eligibility. Before cleanup, a successful second render writes both checked PNGs and QPTs and the revision to a new private comparison directory there. Capture errors stop publication. The Host removes the scratch tree after collecting evidence.

## Publication and recovery

The worker snapshots inputs, checks the decoded PNG dimensions and rechecks source identities. Both PNG and serialized receipt must separately fit `maxOutputBytes` (up to 16 MiB) before exclusive publication. `OUTPUT_SIZE`, `MISSING_GLYPH` and `LAYOUT` leave the destination untouched. Reduce dpi, install a covering font such as Noto Sans CJK SC, or shorten labels. After cancellation or a worker failure inspect the destination before retrying with a new name.

Authentication failure, cancellation, failed candidate readback or a mismatch with the frozen layout bindings stops all publication. A refused revision target or an exceeded candidate export budget keeps the verified baseline. A verified candidate with worse metrics leaves the baseline selected. For `OUTPUT_EXISTS`, choose an unused destination. A structured Broker `RESOURCE_BUSY` with `phase: admission` passes through before final publication starts, preserving `denial` and `retryable: false`. Check capacity before resubmitting. Commit or rename failures, lost acknowledgments and uncertain cleanup retain the Session publication lockout. Inspect the destination and cleanup state before reloading the plugin.

Exit-zero worker refusals carry a closed diagnostic object in `error`, with optional `success: false` on the envelope. The Host formats the validated code, phase, reason and allowed details. For legacy `map.produce` failures, the Host supplies fixed guidance for `PIXEL_LIMIT`, `OUTPUT_SIZE`, `MISSING_GLYPH` and `LAYOUT`. Other legacy or invalid diagnostics yield `PROCESS_FAILED`. The Host discards worker messages. For `map.produce_cartography`, the sandbox reserves native library mapping space in addition to the configured RAM grant. A worker failure without a valid diagnostic reports `PROCESS_FAILED` with phase `execute` and reason `FAILED`. Check runtime memory and page resolution before retrying. Keep URI prefixes such as `data:` out of titles and metadata.

## Dev Note

None.

## Model Experience

### Map export

#### What the model sees

`map.produce` returns file identities, QC and layout metadata. The v2 `map.thematic` record includes the font family, path, face index, glyph coverage count, class counts, QA count and panel rectangles in pixels. `map.produce_cartography` returns the production manifest, applied click-back identities and verified publication facts.

#### Token effect

Receipt size grows with labels and paths. Raster cells and PNG bytes stay in files.

#### KV Cache effect

Tool calls and receipts enter normal Session history. The plugin changes no cache setting.

## Known Limitations and Deferred Work

- The fixed layout alone supports vector overlays. The thematic layout rejects extreme aspect ratios and text that cannot fit at five points. Area and percentage labels are supplied by the caller. GeoPDF requires a GDAL PDF driver with creation and readback support.
