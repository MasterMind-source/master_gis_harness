---
description: "Run vector overlays, local spatial SQL queries, network accessibility, spatial statistics, and cross-run comparisons."
---

# Vector Analysis, Spatial Statistics and Cross-Run Comparison

English | [中文](vector-analytics.zh.md)

<a id="what-problems-it-solves"></a>

This manual covers **Pillar 2 (Spatial Formats, Operators & Cartography)** for vector data: geometry validation, buffers and spatial joins, session-scoped spatial SQL, map selections, road network accessibility, spatial autocorrelation, interpolation, and cross-run comparison.

**Contents**

- [Prerequisites and integrated packs](#prepare-data-and-activate-capabilities)
- [Vector overlays, joins, and spatial SQL](#ask-the-ai-directly)
- [Map selections and local counts](#inspect-selection-and-local-counts)
- [Network accessibility and spatial interpolation](#analyze-networks-and-interpolate)
- [Output verification and comparison](#use-the-workbench-and-check-results)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and integrated packs

Open an authorized writable workspace, close GeoPackages after edits, preserve UTF-8 attributes, use a projected metre CRS for buffers and areas, and keep sources separate from outputs. [Workbench setup](operations.md#choose-and-verify-packs)

| Task | Signed integrated pack | Data and environment |
| --- | --- | --- |
| Minjiang corridor vector analysis & SQL | `gis-pack-vector-data.dspack` | OpenStreetMap waterways, railway, stations, settlements, and sub-basins aligned to `EPSG:32648`, with the Minjiang main stem in a separate layer. |
| Lower Manhattan parcel mapping | `gis-pack-scenario-parcel-map.dspack` (references vector-data and cartography packs) | Clipped NYC Open Data parcels and building footprints in `EPSG:26918`, with a PyQGIS/GDAL renderer supporting Chinese fonts. |
| Road network accessibility | `gis-pack-scenario-accessibility.dspack` (references vector-data and spatial analytics packs) | Approved directed road graph in a projected metre CRS with static distance or time costs and a resolved facility node. |
| Precipitation statistics & interpolation | `gis-pack-spatial-analytics.dspack` | 42 NOAA GHCN-Daily stations (24 Jan 2024) in `EPSG:26918` with station polygons (`station_id`, `precipitation_mm`). |

These procedures run on local files; external PostGIS sources require separate administrator authorization and CRS/ID verification. [Pack activation](operations.md#activate-domain-tools)

<a id="ask-the-ai-directly"></a>

## Vector overlays, joins, and spatial SQL

### Minjiang buffer and sub-basin join

1. Inspect waterways, railway, stations, settlements, and sub-basins read-only for a shared metre CRS, valid geometry, and boundary topology.
2. Buffer the separate main-stem layer by 1 km on each side and extract intersecting settlements or stations into a new layer.
3. Spatially join settlements to sub-basins, count named settlements per sub-basin, and report unmatched points separately.

> Select the settlements within 1 km of the Minjiang main stem. Save the selected features and report the count.

**Expected result.** The buffer selects 13 settlements; the sub-basin join retains all 312 named settlements with zero unmatched points.

![Sichuan vector outputs and feature counts](../assets/manual/sichuan-vector-processing.png)

### Lower Manhattan parcel counts and coverage

1. Count building footprints intersecting each parcel while keeping parcels with zero intersections (multi-parcel buildings count toward each intersected parcel).
2. For coverage percentage, clip footprints to parcel boundaries, guard against overlapping polygons inflating totals, and divide clipped area by parcel area.
3. Save the table and rendered map, then summarize the distribution from the legend.

> Count buildings intersecting each parcel, including parcels with zero buildings. Save the counts and render a map by count.

**Expected result.** Across 799 Lower Manhattan parcels, 16 have zero intersections and the maximum is 11 buildings.

![Lower Manhattan parcels shaded by building-intersection count](../assets/showcase/parcel-map.png)

### Local spatial database SQL

1. With `gis-pack-vector-data.dspack`, bind the active session ID in the private spatial-database catalog allowlist with GeoPackage digests, revisions, primary keys, and typed columns.
2. Query registered layers inside a projected bounding box (`EPSG:32648` for Sichuan) using `gis_spatial_db.query` and save query details.
3. Verify row counts, station categories, and sub-basin areas independently in OGR or SQLite.

> Using UTM 48N eastings 363,000–372,000 m and northings 3,427,000–3,435,000 m near Dujiangyan, query the registered `stations` and `subbasins` layers with spatial SQL, count intersecting features, save both detail files, and include the SQL used.

**Expected result.** Session-scoped native SQL queries return 37 stations and 6 sub-basins (`QC: PASS`), matching independent OGR and SQLite readback.

![Spatial SQL queries and CRS verification for Dujiangyan stations and sub-basins](../assets/manual/sichuan-spatial-sql.png)

<a id="inspect-selection-and-local-counts"></a>

## Map selections and local counts

1. Pick a map feature or attribute row, click **Attach selection (添加选择到对话)**, and confirm the draft label.
2. Query the attached record or request counts within an explicit spatial subset (such as the Minjiang buffer or sub-basin join).
3. Cross-check the reply against source names and types, and review workflow approval digests before running any derived job. [Workflow approval](operations.md#use-the-workbench-and-review-approvals)

> Give me the name and feature type of the attached record.

**Expected result.** The reply matches the currently attached feature (for instance, identifying Yingxiu Town after replacing an expired Dujiangyan selection).

![Sichuan settlement selected on the map and in the attribute table](../assets/manual/map-feature-selection.png)

<a id="analyze-networks-and-interpolate"></a>

## Network accessibility and spatial interpolation

### Road network accessibility

1. Supply the pinned road graph manifest, facility node, and positive cost thresholds in the graph's unit (metres or seconds).
2. Choose outbound (from facility) or inbound (toward facility) traversal and verify counts at each threshold against saved minimum costs. [Network accessibility contract](../../packages/gis/network-access/README.md#deployment-and-contract)

> List the road nodes reachable from this facility within 600 seconds. Use the approved directed graph and save the result.

**Expected result.** The saved table lists reachable nodes, minimum costs, and inclusive threshold counts.

### Global Moran's I

1. Enable global Moran's I on registered asset `ghcn-voronoi` (layer `ghcn_moran_voronoi`, ID `station_id`, value `precipitation_mm`).
2. Use rook/shared-edge neighbors, row-standardized weights, and 999 permutations.

> Calculate global Moran's I for `precipitation_mm` using shared-edge neighbors in `ghcn_moran_voronoi`. Save the permutation result.

**Expected result.** Global Moran's I is approximately `0.318` with permutation `p = 0.001`.

### Precipitation interpolation and cross-validation

1. Run inverse distance weighting (power `2`) on `ghcn_interpolation_sites` (`precipitation_mm`) over an `EPSG:26918` 2 km grid (530,000–640,000 m E, 4,470,000–4,560,000 m N).
2. Evaluate with three spatial CV folds (10 km blocks, seed `20240124`), including unpredicted stations in the coverage denominator.

> Interpolate `precipitation_mm` by inverse distance weighting on the configured grid. Save the raster and the spatial cross-validation report.

**Expected result.** RMSE is approximately `0.557 mm` across 31 predicted holdout stations (with 11 unpredicted stations retained in coverage).

<a id="use-the-workbench-and-check-results"></a>

## Output verification and comparison

1. Check vector/cartography result cards for layer name, feature count, CRS, and path, then reopen files in an independent GIS reader.
2. In **Workflow → Compare runs**, select completed runs from the same session and a baseline only after confirming identical inputs, splits, units, and metric definitions.
3. Export the comparison CSV after verifying the report matches the selected runs. [Batch comparison](workflows.md)

**Expected result.** Outputs match source geometry and settings, and the comparison CSV matches the selected runs and baseline.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Selection has expired | Draft references an outdated selection. | Clear the attachment, reselect, and attach again. |
| Displaced layers or implausible distances | Wrong CRS declaration or coordinate units. | Pause the overlay, confirm CRS/units with the provider, and reproject from verified originals. [CRS recovery](operations.md#recover-from-common-errors) |
| Overlay exceeds resource budget | Study subset exceeds host budget. | Clip to a smaller valid subset and check resources before retrying. |
| Stale approval or comparison | Input or run revision changed. | Review updated inputs, reapprove, and regenerate the comparison before exporting CSV. [Approval recovery](operations.md#recover-from-common-errors) |

<a id="verify-deliverables-and-scientific-limits"></a>

## Runtime boundaries

- **Metric semantics.** Buffers test distance proximity; parcel intersection counts measure contacts while clipped-area ratios measure coverage; global Moran's I summarizes overall association under the chosen neighbor rule.
- **Road accessibility.** Node-based analysis uses a pre-resolved facility node and static graph weights; field traffic rules require separate assessment. [Network limits](../../packages/gis/network-access/README.md#known-limitations-and-deferred-work)
- **Interpolation comparisons.** Ordinary kriging is available via a pinned extension with separate host verification; matched cross-validation comparisons against IDW require identical stations, dates, folds, and coverage denominators. [Back to overview](../../README.md)
