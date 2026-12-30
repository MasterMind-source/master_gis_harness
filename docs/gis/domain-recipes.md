---
description: "Look up integrated packs, repeatable geospatial computation recipes, expected results, and verification steps for seven domains."
---

# Domain Computation Recipes

English | [中文](domain-recipes.zh.md)

<a id="what-problems-it-solves"></a>

Choose the recipe for your source data and computation. Each recipe lists the inputs and verification steps, with reference results for the example data. Work in an authorized writable workspace, preserve source copies, and have the operator verify packs, register inputs, and approve output paths. [Pack activation](operations.md#activate-domain-tools)

| Domain | Signed integrated packs |
| --- | --- |
| [Vector analysis and spatial SQL](#vector-and-spatial-sql) | `gis-pack-vector-data.dspack` for overlays and SQL, or `gis-pack-scenario-parcel-map.dspack` for parcel maps with vector data and professional cartography. |
| [Terrain derivatives, viewshed, and hydrology](#terrain-viewshed-and-hydrology) | `gis-pack-terrain-hydro.dspack` or `gis-pack-scenario-watershed-map.dspack` (terrain and professional cartography). Add `gis-pack-qgis.dspack` when using the QGIS backend. |
| [Scientific rasters and columnar formats](#scientific-formats) | `gis-pack-foundation.dspack`. Built-in decoding of NetCDF, HDF5, Zarr, and GeoParquet requires `L1_OCI` with the prebuilt `gis-oci-sci:v9` image. |
| [Road networks and spatial statistics](#network-and-spatial-statistics) | `gis-pack-scenario-accessibility.dspack` for road networks (vector data and spatial analytics), `gis-pack-spatial-analytics.dspack` for statistics and interpolation. |
| [Point clouds and photogrammetry](#pointclouds-and-photogrammetry) | `gis-pack-3d-pointcloud.dspack` for LAZ/LAS and DSM, `gis-pack-photogrammetry.dspack` for aerial imagery, or `gis-pack-scenario-aerial-reconstruction.dspack` for both. |
| [Control networks and GNSS positioning](#surveying-and-gnss) | `gis-pack-geodesy-survey.dspack` for adjustment and positioning, or `gis-pack-scenario-survey-model.dspack` to combine surveying and point clouds. |
| [QGIS Processing catalog recipes](#qgis-catalog-recipes) | `gis-pack-qgis.dspack` for catalog recipes. Add `gis-pack-scenario-parcel-map.dspack` for parcel cartography. |

Before switching a running instance to a recipe's scenario pack, review pack and tool changes under **Settings → Packs** with **Preview pack switch** (`preview-pack-switch`). After the switch (`switch-packs`) completes, check the active pack and tool availability in the Content center before running the recipe.

[Output verification and troubleshooting](#recover-from-common-errors) · [GDAL/OGR recipe errors](#gdal-ogr-error-guidance) · [Scientific and runtime boundaries](#honest-boundaries-and-advanced-tips)

<a id="vector-and-spatial-sql"></a>

## Vector analysis and spatial SQL

Use a projected metre CRS for buffers and areas, preserve UTF-8 attributes, and close GeoPackages after edits. Stage OpenStreetMap waterways, railway, stations, settlements, and sub-basins in `EPSG:32648`, with the Minjiang main stem in its own layer. For the parcel example, use NYC Open Data parcels and building footprints clipped to the same Lower Manhattan extent in `EPSG:26918` and a PyQGIS/GDAL renderer with Chinese font coverage.

### Minjiang buffer and sub-basin join

1. Inspect waterways, railway, stations, settlements, and sub-basins read-only for a shared metre CRS, valid geometry, and boundary topology.
2. Buffer the separate main-stem layer by 1 km on each side and extract intersecting settlements or stations into a new layer.
3. Spatially join settlements to sub-basins, count named settlements per sub-basin, and report unmatched points separately.

After readback, geometry, and schema checks pass for a native `vector.buffer` workflow step, the built-in extractor computes `featureCount` and `areaM2`. Node evidence exposes both as `verifiedFacts`, and the step receipt binds them via `metadata.verifiedFactsDigest`. [Workflow receipts](workflows.md#use-the-workbench-and-confirm-the-run)

> Select the settlements within 1 km of the Minjiang main stem. Save the selected features and report the count.

Check the settlements selected by the buffer. After the sub-basin join, verify the retained named settlements and report unmatched points.

![Sichuan vector outputs and feature counts](../assets/manual/sichuan-vector-processing.png)

### Lower Manhattan parcel counts and coverage

1. Count building footprints intersecting each parcel while keeping parcels with zero intersections (multi-parcel buildings count toward each intersected parcel).
2. For coverage percentage, clip footprints to parcel boundaries, guard against overlapping polygons inflating totals, and divide clipped area by parcel area.
3. If a GDAL/OGR recipe needs a GeoPackage, convert eligible parcel GeoJSON with `gis_io_convert.batch` using `vector_geojson_to_gpkg`, or start with a prepared GeoPackage. Save the table and render the map with `map.produce_cartography`. [Conversion guidance](creation-mode.md#recover-from-common-errors)
4. Summarize the distribution from the legend. To deliver the verified `layout.png` as a ZIP, use `gis.delivery.export` with `single-v1` in the same Session. [Layout delivery](creation-mode.md#honest-boundaries-and-advanced-tips)

> Count buildings intersecting each parcel, including parcels with zero buildings. Save the counts and render a map by count.

Check the building count for each parcel, confirm that zero-intersection parcels are retained, and cover the maximum count in the legend.

![Lower Manhattan parcels shaded by building-intersection count](../assets/showcase/parcel-map.png)

### Local spatial database SQL

1. With `gis-pack-vector-data.dspack`, bind the active session ID in the private spatial-database catalog allowlist with GeoPackage digests, revisions, primary keys, and typed columns.
2. Call `gis_spatial_db.query` with the `bbox_intersects_v1` template once per registered layer. Specify the bounding box in the layer’s projected CRS (`EPSG:32648` for Sichuan). Record the template, bound parameters, and output files. Any SQL shown in the explanation is an illustrative equivalent.
3. Verify row counts, station categories, and sub-basin areas independently in OGR or SQLite.

> Using UTM 48N eastings 363,000–372,000 m and northings 3,427,000–3,435,000 m near Dujiangyan, run `bbox_intersects_v1` separately for the registered `stations` and `subbasins` layers. Count intersecting features, save both detail files, and report the template, bound parameters, and output paths.

Use independent OGR and SQLite readback to verify the selected stations and sub-basins, query bounds, and bound parameters.

![Spatial SQL queries and CRS verification for Dujiangyan stations and sub-basins](../assets/manual/sichuan-spatial-sql.png)

These recipes use local files. External PostGIS sources require separate administrator authorization and verification of CRS and feature IDs. For interactive selections and review of rendered maps, see [map selection and visual review](visualization-studio.md#map-selection-and-visual-review).

<a id="terrain-viewshed-and-hydrology"></a>

## Terrain derivatives, viewshed, and hydrology

Use a trusted `.qgs` or `.qgz` project with readable local layers. For the Minjiang examples, stage a Copernicus GLO-30 DEM clipped to `EPSG:32648` with north-up, square metre-based pixels, declared NoData, and the EGM2008 vertical datum. Align the OSM main stem and towns with the sub-basins and DEM.

### Slope, aspect, hillshade, and watersheds

1. Open the Minjiang project and verify DEM, river, and settlement alignment alongside elevation units, vertical datum, NoData mask, outlet position, and extent.
2. Derive slope, aspect, and hillshade as separate rasters while retaining the source DEM.
3. Route flow on the projected DEM to delineate watersheds and check basin/outlet placement against rivers and terrain. [Hydrology recipes](../../packages/gis/ext-qgis-processing/README.md#interaction-details)

> Use the clipped Minjiang DEM to calculate slope, aspect, and hillshade. Save each result separately.

Open the three derivative rasters independently and check alignment with the source DEM. For water-level screening, check whether inundation extends to the DEM edge. [Screening limits](#honest-boundaries-and-advanced-tips)

**SAGA OCI.** The SAGA image provides `grid_filter` for filtering. If the deployment lacks the approved `ta_morphometry` module, SAGA slope and aspect recipes return `BACKEND_UNAVAILABLE`. Check which GRASS GIS or GDAL operators the current host supports, then verify input CRS, grid, NoData, and slope and aspect units.

### Terrain viewshed

1. Prepare a projected metre DEM with declared CRS and NoData and install `gis-pack-terrain-hydro.dspack`.
2. Specify observer coordinates in the DEM CRS, height above ground, and an explicit maximum distance (`max_distance_m`).
3. Reopen the GeoTIFF in GDAL or QGIS to verify dimensions, CRS, and the counts of visible cells, zeros, and NoData cells.

> Use `data/dem-utm48n.tif` to create a viewshed map near Dujiangyan at easting 367,700 m, northing 3,430,040 m, observer height 2 m, maximum distance 5,000 m. Save as `sichuan-viewshed.tif` and report the pixel counts.

Use GDAL readback to verify the viewshed CRS and counts for visible, zero, and NoData cells. Zeros include cells beyond the 5 km radius. To count obscured cells within the radius, apply a distance mask before counting zeros. The pinned GDAL backend uses straight line-of-sight with curvature disabled and zero refraction.

![Dujiangyan 5,000 m viewshed pixel counts and model notes](../assets/manual/sichuan-viewshed.png)

<a id="scientific-formats"></a>

## Scientific rasters and columnar formats

For built-in scientific decoding, select `L1_OCI` and provision the prebuilt local `gis-oci-sci:v9` image. Explicit Native (Bubblewrap) mode makes the decoder return `SCIENTIFIC_OCI_REQUIRED`. For annual precipitation, use NOAA GPCP 2024 monthly and daily NetCDF subsets for northeastern North America, with local HDF5, unsharded Zarr v3, and unfiltered Zarr v2 copies of the monthly grid. Preserve dates, coordinates, and units. For the geographic table, use NYC borough GeoParquet with GPCP statistics and NOAA GHCN-Daily station CSVs. Record station and grid units separately.

1. **Catalog refresh.** Have the host operator refresh metadata for registered NetCDF, HDF5, Zarr (full directory with chunks), or GeoParquet sources. Check variables, dimensions, CRS, time/coordinate ranges, geometry columns, and field schemas. [Scientific metadata refresh](../../packages/gis/metadata-index/README.md)
2. **Export request.** Specify variable, time range, and separate output files (all periods for annual precipitation, original format for GeoParquet).
3. **Independent readback.** Verify GeoTIFF band ordering, grid size, CRS, units, and NoData masks alongside GeoParquet geometries and bounds.

> Export the registered monthly and daily precipitation grids as separate GeoTIFF time series, and copy the borough GeoParquet with all fields and geometries. List each output with its time-period or feature count.

**Expected result.** Separate GeoTIFFs contain 12 monthly bands and 366 daily bands. The GeoParquet copy retains all five boroughs and fields.

![Precipitation time-series exports and the borough GeoParquet copy](../assets/manual/scientific-data-import.png)

Catalog refresh reads bounded headers or footers and can leave coordinate ranges unknown. For a full summary of the exported dataset, reopen the output and check the actual bands, attributes, and geometry. Approval verifies a full-file digest or the canonical Zarr digest.

<a id="network-and-spatial-statistics"></a>

## Road networks and spatial statistics

Use an approved directed road graph in a projected metre CRS with static distance or time costs and a resolved facility node. The precipitation example uses 42 NOAA GHCN-Daily stations from 24 January 2024 in `EPSG:26918` and station polygons with `station_id` and `precipitation_mm`.

### Road network accessibility

In OCI mode, use an image with a stable NetworkX release in the range `>=3.6.1, <4`. The accessibility receipt records the version used to compute the result.

1. Supply the pinned road graph manifest, facility node, and positive cost thresholds in the graph's unit (metres or seconds).
2. Choose outbound (from the facility) or inbound (toward the facility) traversal and verify counts at each threshold against saved minimum costs. [Network accessibility contract](../../packages/gis/network-access/README.md#deployment-and-contract)

> List the road nodes reachable from this facility within 600 seconds. Use the approved directed graph and save the result.

**Expected result.** The saved table lists reachable nodes, minimum costs, and inclusive threshold counts.

### Global Moran's I

1. Enable global Moran's I on registered asset `ghcn-voronoi` (layer `ghcn_moran_voronoi`, ID `station_id`, value `precipitation_mm`).
2. Use rook/shared-edge neighbors, row-standardized weights, and 999 permutations.

> Calculate global Moran's I for `precipitation_mm` using shared-edge neighbors in `ghcn_moran_voronoi`. Save the permutation result.

Record global Moran’s I, the permutation p-value, the spatial weights, and the number of permutations so the result can be checked.

### Precipitation interpolation and cross-validation

1. Run inverse distance weighting (power `2`) on `ghcn_interpolation_sites` (`precipitation_mm`) over an `EPSG:26918` 2 km grid (530,000–640,000 m E, 4,470,000–4,560,000 m N).
2. Evaluate with three spatial CV folds (10 km blocks, seed `20240124`), including unpredicted stations in the coverage denominator.

> Interpolate `precipitation_mm` by inverse distance weighting on the configured grid. Save the raster and the spatial cross-validation report.

Report holdout station coverage and RMSE for stations with valid predictions separately. Keep unpredicted stations in the coverage denominator.

<a id="pointclouds-and-photogrammetry"></a>

## Point clouds and photogrammetry

Record horizontal CRS, height units, and vertical datum before processing. For the New York example, use compatible PDAL, USGS 3DEP NYC LAZ, an uncompressed LAS 1.2 subset (point format 1), and a projected metre DSM grid.

### LAZ and LAS inspection and DSM gridding

1. **LAZ/LAS inspection.** Inspect compressed LAZ with the LAZ reader and uncompressed LAS 1.2 with the dedicated LAS inspector. Compare point counts, bounds, and CRS against source metadata.
2. **DSM generation.** Generate a projected metre DSM (e.g., `EPSG:26918`, 583,720–584,200 m E, 4,507,520–4,507,920 m N, 4 m grid, 6 m radius) and retain its checksum.

> Inspect the registered LAZ and LAS subset, then generate a DSM from the LAZ using the supplied extent and grid settings.

**Expected result.** Two inspection reports and a checksummed DSM. For the GLB conversion, receipt checks, and browser preview, see [WebGL2 3D terrain picking](visualization-studio.md#webgl2-3d-terrain-picking).

### Aerial imagery inspection and reconstruction

Use the three original Aukerman JPEGs from the OpenDroneMap example with EXIF intact. Check host engine readiness before submitting a reconstruction stage.

1. **Camera inspection.** Inspect EXIF and camera metadata. The 16 MiB ceiling applies to the combined JPEG request, so it also bounds each single image.
2. **Overlap matching.** Run an approved feature matcher to verify adjacent-image correspondences as overlap evidence.
3. **Engine-checked reconstruction.** Confirm host engine readiness per stage: COLMAP for matching/sparse reconstruction, or an approved OpenDroneMap recipe for dense clouds/orthophotos.
4. **Product review.** Check input lists, engine receipts, and output coverage before delivery.

> Inspect these aerial photos and check adjacent-image overlap. List the reconstruction stages this host can run and the engine each requires.

**Expected result.** Camera metadata report, verified match pairs where available, and explicit stage/engine readiness.

<a id="surveying-and-gnss"></a>

## Control networks and GNSS positioning

Use pinned GNU Gama for the Stroner 1D leveling example with a fixed benchmark, weights, and tolerance. Use the four-leg Jezerka example for 2D traverse closure. Stage York RINEX 2.11 for pinned GeoRinex and the GSI 0759 RINEX 2.10 observation and navigation pair for RTKLIB `rnx2rtkp`.

1. **1D leveling adjustment.** Run GNU Gama with one fixed benchmark, verified weights, and declared tolerance. Save unknown heights, residuals, and global test results.
2. **2D traverse closure.** Run closure verification against project tolerances (e.g., 0.1 m linear, 60″ angular, 0 m height).
3. **GNSS quality inspection.** Inspect RINEX 2.11 observations via pinned GeoRinex for scanned epochs, coverage, and missing fields.
4. **Single-point GPS solution.** Run offline RTKLIB on the registered RINEX 2.10 observation/navigation pair and save raw and per-epoch position reports.

> Adjust the registered leveling network and check the closed traverse against the supplied tolerances. Save both reports and flag any failed checks.

> Inspect the York observation file and run single-point positioning for the registered GSI observation and navigation pair. Save the quality report and the solved and unsolved epoch counts.

**Expected result.** Separate leveling, traverse, GNSS quality, and RTKLIB epoch-solution reports.

![Traverse closure and offline GPS positioning reports](../assets/manual/survey-positioning.png)

| Metric | Meaning | Reading guide |
| --- | --- | --- |
| Signed / max absolute residual | Adjusted minus observed height difference and largest magnitude. | Inspect sign, unit, weights, and declared tolerance. |
| 95% global test (χ²) | Weighted residual consistency vs. unit-weight variance and DOF. | If failed, audit observations and weights before accepting. |
| Linear / angular / height closure | Closed traverse offsets in metres or arcseconds. | Compare each absolute value against its own tolerance. |
| Scanned epochs & missing fields | Inspected epochs and blank/zero satellite/code fields. | Interpret completeness strictly within the scanned scope. |
| Solved / unsolved epochs | Observed epochs with and without RTKLIB positions. | Compare against total epochs to gauge availability. |

<a id="qgis-catalog-recipes"></a>

## QGIS Processing catalog recipes

Use the `EPSG:26918` NYC Open Data parcel layer. The installed recipe catalog runs through the approved `qgis_process` binary. Signed custom scripts and `.model3` snapshots require `gis-pack-qgis.dspack` plus `gis-pack-geoai-dev.dspack` in a separately authorized developer instance and follow the [Creation Mode trial and signing workflow](creation-mode.md#author-and-trial-extensions).

1. Verify PyQGIS/GDAL, the approved `qgis_process` binary, and the recipe catalog so recipe digests match approvals. [Processing setup](../../packages/gis/ext-qgis-processing/README.md#interaction-details)
2. Run parcel centroids and convex hulls into separate GeoPackages.

> Run QGIS centroids on the New York parcel layer and save the points to a separate GeoPackage. Report the output path.

Check centroid and convex-hull counts against the input parcel count and verify the output geometry types.

The [parcel count map above](#vector-and-spatial-sql) shows the source parcels styled by building intersections. Reopen the Processing outputs separately to check their geometry types and counts.

<a id="recover-from-common-errors"></a>

## Output verification and troubleshooting

Check result cards for project, layer name, geometry type, feature count, CRS, units, and output path. Reopen output files in an independent GIS reader and compare them with the source and reviewed settings.

| Domain | Output check | Symptom and recovery |
| --- | --- | --- |
| Vector and SQL | Verify GeoPackage geometry, counts, UTF-8 attributes, CRS, and SQL row counts in OGR or SQLite. | For displaced layers or implausible distances, pause the overlay, confirm CRS and units with the provider, and reproject verified originals. If the overlay exceeds the resource budget, clip to a smaller valid subset and check resources before retrying. Clear expired selections and reattach. [CRS recovery](operations.md#recover-from-common-errors) · [Multi-feature selection recovery and budgets](visualization-studio.md#map-selection-and-visual-review) |
| Terrain and hydrology | Reopen rasters and check alignment, extent, NoData, and outlet placement. | For `BACKEND_ERROR` in `gdal:cliprasterbyextent`, run `gis-doctor` or rerun the check in **Settings → Diagnostics**. Ensure `qgis_process` and, when needed, `gdal_translate` are visible on the native worker's `/usr/bin:/bin` PATH as well as checking the host shell. |
| Scientific formats | Verify GeoTIFF time order, dimensions, and masks, plus GeoParquet bounds, fields, and geometry. | If a source changed or a bounded read left the catalog stale or a range unresolved, refresh the registered input and verify bounds from source metadata. |
| Networks and statistics | Check traversal direction and minimum costs at each inclusive threshold. Match statistic settings and compare covered and uncovered holdout counts. | If inputs or the run revision changed, reapprove and regenerate the comparison before CSV export. [Run recovery](workflows.md#recover-from-common-errors) |
| Point clouds and photogrammetry | Match point counts, bounds, and CRS to source metadata and the DSM checksum to the receipt. For GLB, check triangle count, frame, origin, and units. Verify aerial input lists, engine receipts, and coverage. | If the LAS inspector rejects compressed input, use the approved LAZ reader and generate a DSM. If a JPEG request exceeds 16 MiB total, split it into smaller groups preserving EXIF. If the engine check stops the run, retain camera and match reports and provision the required COLMAP or OpenDroneMap engine. Resolve WebGL2 or GLB approval errors and expired picks in [3D preview troubleshooting](visualization-studio.md#recover-from-common-errors). |
| Surveying and GNSS | Verify benchmark, unknown and observation counts, weights, signed residuals, and each closure tolerance. Check station ID, GPS time, scan scope, and solved/unsolved epoch ratios. | If positioning cannot start, provision pinned GeoRinex or RTKLIB and check station ID, RINEX version, and observation/navigation pairing. |
| QGIS Processing | Verify the approved binary and recipe digest, and reopen each output GeoPackage to check CRS, geometry, and count. | For `EXTENSION_NOT_ACTIVE` or `EXTENSION_REVOKED` on custom runs, check snapshot status. Select an active approved snapshot or stop using the revoked snapshot and approve a replacement. [Extension lifecycle and revocation](creation-mode.md#lifecycle-and-revocation) |

<a id="sandbox-runner-errors"></a>

### Sandbox and adapter errors

SAGA GIS, GRASS GIS, OTB, WhiteboxTools, PDAL, OpenDroneMap, OGC Processes, COLMAP and RTKLIB report runner failures separately from output quality checks. Where an adapter probes its engine in the sandbox at startup, admission and runtime failures can prevent registration and surface at load time. `OUTPUT_QC_FAILED` or `QC_FAILED` indicates a failed adapter output check, such as an invalid worker reply. Use the reported check to decide what to correct.

| Report | What to do |
| --- | --- |
| `RESOURCE_BUSY` with `phase: admission` and a capacity report | The sandbox operation did not start. Follow `retryable: false`. Check active leases and available capacity or reduce the request before trying again. [Broker recovery](operations.md#recover-broker-leases) |
| `CLEANUP_FAILED`, `OUTCOME_UNKNOWN` or `PUBLICATION_UNKNOWN` | Inspect process exit, scratch cleanup and the destination before starting dependent work. Some adapters require recovery before accepting further calls. |
| OGC Processes `APPROVAL_CONSUMED` or `SUBMISSION_UNKNOWN` | The submission claim consumes the approval even if readback or local publication fails. Reconcile an unknown remote submission before requesting a fresh approval. |
| PostGIS `REMOTE_STATE_UNKNOWN` or `PUBLICATION_FAILED` | A structured Broker refusal before query admission preserves its capacity report. With unknown remote state, inspect the query and rollback before resuming. `PUBLICATION_FAILED` means the query completed and artifact publication failed with `retryable: false`. Inspect the destination before taking further action. |

<a id="gdal-ogr-error-guidance"></a>

### GDAL/OGR recipe errors

For `gis_ext_gdal_ogr.run`, use the message category to identify what to fix. File paths are relative to the session workspace and use forward slashes.

| Message category | What to fix |
| --- | --- |
| Path | Use an existing input such as `data/input.gpkg`. For writes, choose a fresh name such as `out/result.gpkg` in an existing workspace directory. |
| Format | Match the dataset to the recipe. Use a single GeoTIFF (`.tif` or `.tiff`) or GeoPackage (`.gpkg`) as required. For writes, match the requested format and the output extension, for example `GTiff` and `out/result.tif`. |
| Layer | Set `layer` to an exact existing vector layer name. For raster cutlines, set `cutlineLayer` to a nonempty polygon layer with a declared CRS in a file such as `data/mask.gpkg`. |
| Parameters | Check the recipe's names, types and ranges. For clip bounds, set `west` below `east` and `south` below `north`. |

Receipts keep workspace-relative file paths and replace absolute host paths in metadata such as CRS names with `[redacted]`. [GDAL/OGR adapter and recipes](../../packages/gis/ext-gdal-ogr/README.md#troubleshoot-a-call)

<a id="honest-boundaries-and-advanced-tips"></a>

## Scientific and runtime boundaries

- **Metric semantics.** Buffers measure distance proximity. Parcel intersection counts measure contacts, and clipped-area ratios measure coverage. Global Moran's I summarizes overall association under the chosen neighbor rule.
- **Road accessibility.** Node-based analysis uses a pre-resolved facility node and static graph weights. Check actual traffic rules and coverage independently. [Network limits](../../packages/gis/network-access/README.md#known-limitations-and-deferred-work)
- **Interpolation comparisons.** Ordinary kriging is available via a pinned extension with separate host verification. Matched cross-validation comparisons against IDW require identical stations, dates, folds, and coverage denominators.
- **Flood screening and viewshed.** The 735 m screening result reaches the DEM edge. Conditions beyond the grid remain unresolved. The fixed GDAL viewshed backend uses straight-line visibility with curvature disabled and zero refraction.
- **Scientific format limits.** Built-in readers support numeric rectilinear or affine grids, self-contained HDF5 without external links, virtual datasets, or external filter plugins, and local unsharded Zarr v2/v3. Decoding limits cover chunk count, decompressed bytes, and expansion ratio. [Format and codec limits](../../packages/gis/io-convert/README.md)
- **3D and photogrammetry scope.** WebGL2 returns intersections with gridded mesh triangles. Validate raw LAZ points separately and mark unresolved CRS, height units, and vertical datum as unknown. A DSM mesh verifies surface gridding. Verify dense models and orthophotos using the configured reconstruction engine's receipts. [Camera inspection limits](../../packages/gis/photo-camera/README.md)
- **Surveying & GNSS scope.** GNU Gama runs 1D fixed-datum leveling. RTKLIB runs standalone GPS without differential corrections. Verify field accuracy and benchmark stability independently.
- **QGIS rendering and desktop.** Mode B opens `.qgs` or `.qgz` for headless PyQGIS preview and Processing. GeoPDF atlases export independently georeferenced single pages. Assemble and check multi-page files on the host. Mode A handover requires a `.qgz` project with workspace-relative layer paths. A missing `xpra` helper typically reports `MODE_A_UNAVAILABLE`. A desktop launch or later failure can report `MODE_A_FAILED`. If handover has started, abort it to return to Mode B. See [Mode A requirements](visualization-studio.md#stream-the-optional-mode-a-desktop) and [Mode B cartography and multi-page `atlasQaPolicy` sampling](visualization-studio.md#qgis-mode-b-cartography).

Use [Operations](operations.md#data-preflight-and-reprojection) for data preflight, [Visualization Studio](visualization-studio.md#map-selection-and-visual-review) for map review, [Creation Mode](creation-mode.md#author-and-trial-extensions) for custom operators, [Computation Workflows](workflows.md#deliver-engineering-and-ro-crate) for batch delivery, and [GeoAI](geoai.md#interpret-offline-evaluation) for independent spatial holdout evaluation.