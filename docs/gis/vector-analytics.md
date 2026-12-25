---
description: "Find settlements near the Minjiang, count buildings by New York parcel, and compare spatial statistics that use the same data and validation rules."
---

# Urban vector analysis, spatial statistics and cross-run comparison

English | [中文](vector-analytics.zh.md)

<a id="what-problems-it-solves"></a>

Use local vector layers to find features near a river, count buildings by parcel, and analyze spatial patterns. Verify results against the source data and compare runs with matching analysis settings.

**Contents**

- [Prerequisites and packs](#prepare-data-and-activate-capabilities)
- [Vector validation, overlay, and spatial joins](#ask-the-ai-directly)
- [Map selections and local statistics](#inspect-selection-and-local-counts)
- [Network accessibility and spatial interpolation](#analyze-networks-and-interpolate)
- [Output verification](#use-the-workbench-and-check-results)
- [Troubleshooting](#recover-from-common-errors)
- [Known limitations](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and packs

Open the workbench in an authorized, writable workspace. Close GeoPackages after saving edits. Preserve Chinese names in UTF-8, use a projected coordinate reference system (CRS) in metres for buffer and area calculations, and keep sources separate from outputs. [Workbench setup and host requirements](operations.md#choose-and-verify-packs)

| Task | Signed pack archive | Data and environment |
| --- | --- | --- |
| Minjiang corridor vector analysis | `gis-pack-vector-data.dspack` | Prepare OpenStreetMap waterways, railway, stations, and settlements for the Sichuan Minjiang–Dujiangyan–Chengdu–Kunming corridor, plus the prepared sub-basin polygons. Keep the Minjiang main stem in a separate layer. Align the inputs to `EPSG:32648`. |
| Lower Manhattan parcel mapping | `gis-pack-scenario-parcel-map.dspack` with the vector-data and cartography packs it references | Clip NYC Open Data parcels and building footprints to the same study area in `EPSG:26918`. Use a working PyQGIS/GDAL renderer with Chinese fonts for the map. |
| Road network accessibility | `gis-pack-scenario-accessibility.dspack`, which references the vector-data and spatial analytics packs | Prepare an approved directed road graph in a projected CRS in metres, with static distance or time costs and a known facility node. |
| Precipitation statistics | `gis-pack-spatial-analytics.dspack` | Prepare 42 NOAA GHCN-Daily stations for 24 January 2024, a projected point layer in `EPSG:26918`, and station polygons for defining neighbors. Retain station IDs and daily precipitation in millimetres. |

Use local files for these procedures. For an existing PostGIS source, have the administrator configure and authorize it separately. Check its CRS and feature IDs against the local extraction. [Pack activation](operations.md#activate-domain-tools)

<a id="ask-the-ai-directly"></a>

## Vector validation, overlay, and spatial joins

### Identify settlements and stations near the Minjiang

1. Inspect the waterways, railway, stations, settlements, and sub-basins for a common metre-based CRS and empty or invalid geometries. Check waterway and sub-basin boundary topology. Perform the initial inspection in read-only mode.
2. Buffer the separate main-stem layer by 1 km on each side. Use a spatial overlay to select settlements or stations in the buffer. Save a new spatial layer and keep its Chinese names and metre coordinates.
3. Join the settlements to sub-basins by location. Save a new layer with sub-basin IDs, preserving the source geometry and names. Count named settlements by sub-basin and report unmatched points separately.

> Select the settlements within 1 km of the Minjiang main stem. Save the selected features and report the count.

**Expected result.** The Sichuan buffer example yields 13 settlement records. The sub-basin join preserves the geometry and names of all 312 named settlement records and reports zero unmatched points.

![Sichuan vector outputs and feature counts](../assets/manual/sichuan-vector-processing.png)

### Count building intersections and calculate parcel coverage

1. Intersect parcels with building footprints and count buildings per parcel. Keep all parcels and record zero where none intersect. A building that intersects several parcels contributes to each parcel's count.
2. For area and coverage, clip building footprints at the parcel boundaries. Check that overlaps do not inflate the area totals. Sum the area inside each parcel and use the parcel area as the denominator for its coverage percentage.
3. Save the computed results and the count map. Open the saved map and read the count classes from its legend. Ask the assistant to summarize the distribution, explain the colors, and give the image path.

> Count buildings intersecting each parcel, including parcels with zero buildings. Save the counts and render a map by count.

**Expected result.** The Lower Manhattan count map covers 799 parcels. Sixteen have zero intersections and the maximum is 11 buildings. Darker colors indicate higher counts.

![Lower Manhattan parcels shaded by building-intersection count](../assets/showcase/parcel-map.png)

### Query a local spatial database with SQL

1. With `gis-pack-vector-data.dspack`, have the operator bind the current session ID in the private spatial-database catalog allowlist with the registered GeoPackage digests, revisions, primary keys, and typed columns.
2. Specify the study bounding box in the registered layers' projected CRS (`EPSG:32648` for the Sichuan corridor) and ask for single-layer spatial SQL queries (`gis_spatial_db.query`) plus saved detail outputs.
3. Reopen the outputs or query the source GeoPackages independently with OGR/SQLite to verify row counts, station kinds, and sub-basin areas.

> Using UTM 48N eastings 363,000–372,000 m and northings 3,427,000–3,435,000 m near Dujiangyan, query the registered `stations` and `subbasins` layers with spatial SQL, count intersecting features, save both detail files, and include the SQL used.

**Expected result.** In the Dujiangyan window, the session-scoped native SQL queries return 37 stations and 6 sub-basins with `QC: PASS`, matching independent OGR and SQLite readback.

![Spatial SQL queries and CRS verification for Dujiangyan stations and sub-basins](../assets/manual/sichuan-spatial-sql.png)

<a id="inspect-selection-and-local-counts"></a>

## Map selections and local statistics

1. Select a map feature or its row in the attribute table. Click **Attach selection** (添加选择到对话) and check the label in the draft.
2. Ask about the attached record. For local counts, use the subset or spatial grouping defined by the analysis, such as the Minjiang buffer or the sub-basin join.
3. Check the reply against the source name and feature type. If a workflow requests approval, review the steps, inputs and parameters, pinned assets, and resource budget before allowing it. Reject the run if any item differs from the intended scope. [Workflow approval](operations.md#use-the-workbench-and-review-approvals)

> Give me the name and feature type of the attached record.

**Expected result.** The reply identifies the current selection. For example, if a Dujiangyan selection expires and you attach Yingxiu, check that the reply identifies Yingxiu Town.

![Sichuan settlement selected on the map and in the attribute table](../assets/manual/map-feature-selection.png)

<a id="analyze-networks-and-interpolate"></a>

## Network accessibility and spatial interpolation

### Calculate road network accessibility

1. Supply the pinned road graph manifest, the facility node, and positive thresholds in the graph's cost unit, metres or seconds.
2. Set the direction from the facility for outbound access or toward it for inbound access. Check the count at each threshold against the reachable nodes and minimum costs in the saved result. [Network accessibility inputs and outputs](../../packages/gis/network-access/README.md#deployment-and-contract)

> List the road nodes reachable from this facility within 600 seconds. Use the approved directed graph and save the result.

**Expected result.** The output lists reachable nodes and their minimum costs, with counts by threshold including nodes exactly at the threshold.

### Measure spatial association with Moran's I

1. Enable the global Moran's I capability. Use the registered asset `ghcn-voronoi`, layer `ghcn_moran_voronoi`, with `station_id` as the identifier and `precipitation_mm` as the value.
2. Define neighbors by a shared edge, standardize weights by row, and use 999 permutations. Save the result separately.

> Calculate global Moran's I for `precipitation_mm` using shared-edge neighbors in `ghcn_moran_voronoi`. Save the permutation result.

**Expected result.** For the prepared stations and settings, global Moran's I is approximately 0.318 and the permutation p-value is 0.001.

### Interpolate precipitation and assess error

1. Use `ghcn_interpolation_sites` with `precipitation_mm` in millimetres. Set a 2 km grid in `EPSG:26918` with west, south, east, and north bounds of 530,000, 4,470,000, 640,000, and 4,560,000 metres respectively. Set the inverse distance weighting power to 2.
2. Use three spatial cross-validation folds with 10 km blocks and seed `20240124`. Save the prediction map and validation errors. Include stations without predictions in the denominator for coverage.

> Interpolate `precipitation_mm` by inverse distance weighting on the configured grid. Save the raster and the spatial cross-validation report.

**Expected result.** The root mean square error is approximately 0.557 mm for the 31 of 42 holdout stations with predictions. The other 11 count toward coverage.

<a id="use-the-workbench-and-check-results"></a>

## Output verification

1. Check the cartography and vector result cards for layer name, feature count, CRS, and output path. Reopen the saved files in a separate GIS reader. Compare positions and Chinese names with the source and verify unmatched rows, zero counts, and the denominator used for parcel coverage.
2. In **Workflow → Compare runs**, select completed runs from the current session, choose a baseline, and generate the comparison. Before interpreting differences, check that the input data, splits, units, and metric definitions match.
3. Download the CSV after confirming the report reflects the current runs. [Workflow comparison and CSV](workflows.md)

**Expected result.** Each saved result matches its source and analysis settings. The comparison and CSV describe the selected completed runs and baseline.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Selection has expired | The draft references an old map or table selection. | Remove the attachment, select the correct feature again, and attach the fresh selection. |
| Layers are far apart or distances are implausible | The CRS declaration or coordinate units may be wrong. | Pause the overlay, confirm CRS and units with the data provider, and save a corrected copy from the verified original. [Terrain and CRS recovery](operations.md#recover-from-common-errors) |
| Overlay exceeds its resource budget | The study subset is too large for the available resources. | Restrict the overlay to a valid subset of the study area and check the resources before retrying. |
| Approval or comparison is stale | The input or run revision changed. | Review the changed input, approve again when prompted, and regenerate the comparison before downloading the CSV. [Approval recovery and resource limits](operations.md#recover-from-common-errors) |

<a id="verify-deliverables-and-scientific-limits"></a>

## Known limitations

- **Spatial interpretation.** A buffer finds features within the chosen distance. Parcel intersection counts measure contacts and footprint coverage measures area. Global Moran's I measures overall spatial association under the chosen field and neighbor rule.
- **Road accessibility.** The node-based procedure uses a pre-resolved facility node and static graph costs. Assess real travel rules and field coverage separately. [Network accessibility limitations](../../packages/gis/network-access/README.md#known-limitations-and-deferred-work)
- **Interpolation comparisons.** Ordinary kriging is available through a pinned extension with separate host verification. A matched error comparison against inverse distance weighting remains unavailable for the example. Score both methods using the same stations, date, spatial folds, coverage denominator, and metric definition.
