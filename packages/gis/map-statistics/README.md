---
description: "Classify numeric observations for thematic map legends, including the pinned Census State Gazetteer."
kind: package-bundle
---

# Census area legends

English | [中文](README.zh.md)

## Summary

Classify numeric observations for thematic map legends, including the pinned Census State Gazetteer.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-map-statistics@0.1.0` registers `map.statistics.area_legend`. It builds a choropleth legend from published land or water area attributes for the 50 states, the District of Columbia and Puerto Rico.

## Deploy and invoke

The result includes `output.path`, `output.sha256` and `output.sizeBytes` for `legend.json`. Check every other published file against `receipt.json`.

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Set a canonical absolute `workspaceRoot` and approve one or more `inputs` entries with a relative `path` and `sha256`. Place the [original 2024 State Gazetteer ZIP](https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_state_national.zip) in `assets/`, create `runs/` and enable workspace writes. The supported digest is `608678c4b1aee5bd7577d7ee8754763af5b9c662d44cef23f30fead56d9284ae`. Credit the U.S. Census Bureau when reusing the data. [Source and units](https://www.census.gov/programs-surveys/geography/technical-documentation/records-layout/gaz-record-layouts/gaz24-record-layouts.html)

```json
{"input":"assets/2024_Gaz_state_national.zip","field":"ALAND","classCount":5,"output":"runs/land-legend"}
```

Choose `ALAND` or `AWATER` and request 2–12 equal-width classes. Each interval includes its lower bound. The final interval also includes its upper bound. Tied values stay together, zero is a valid area and constant data yields one class. Empty classes remain in the legend. The output stores exact rational thresholds in square metres and display labels rounded half up to three decimal places in square kilometres. Use the exact bounds or the GEOID-keyed `assignments.tsv` for map joins.

The tool writes `legend.json`, `assignments.tsv` and a versioned `receipt.json` with verified source history, method, counts and output hashes. The offline Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library ZIP and TSV input, Bubblewrap and GNU coreutils. The source budget is 16 KiB and the deadline is 30 seconds. The tool refuses output collisions and waits for worker exit on cancellation.

### Classify a numeric column or series

`map.statistics.classify` accepts `values` or an approved `input` GeoJSON FeatureCollection with a case-sensitive `field`. A GeoJSON approval pins its relative `assets/` path and full SHA-256 in `inputs`. Both forms require an unused `runs/` output and a requested class count `k` from 1 to 12.

```json
{"values":[2,3,9,10,null,-999],"nodata":-999,"method":"jenks","k":2,"output":"runs/thematic"}
```

`equal` divides the sample range into equal widths. `quantile` chooses cumulative frequency cuts while keeping ties together. `jenks` finds the exact Fisher–Jenks partition of sorted, weighted unique values with dynamic programming and reports goodness of variance fit. Equal-cost partitions use the earlier cut. `stddev` spaces cuts one population standard deviation apart, centered on the mean, and retains cuts interior to the sample range.

Null, absent, nonfinite and configured nodata observations are excluded. A column with a nonnumeric value or a series without any eligible observations is refused. Class count is capped by unique values, and a constant series yields one closed class. Intervals include their lower endpoint and exclude the upper endpoint except for the final closed upper endpoint. Quantile and Jenks cuts mark the first observation in the next class, so the final interval can be a singleton. Frequencies use eligible observations as the denominator.

`legend.json` records breaks, classes and per-class counts and frequencies. `assignments.tsv` preserves one-based input order and leaves the class index blank for excluded observations. `receipt.json` binds `gis.receipt.v2` facts to the legend hash and records both output file hashes. The limits are 16 MiB per GeoJSON file, 100,000 observations, and 2,048 unique values when a Jenks partition requires a search.

## Dev Note

None.

## Model Experience

### Area classification legend

#### What the model sees

`map.statistics.area_legend` returns the selected field, rational thresholds, per-class counts and area sums, and references to the join table and receipt.

#### Token effect

One declaration and the selected legend bins enter the context. Per-geography rows stay in the TSV artifact. The generic tool adds one declaration and returns class counts, frequencies and artifact references.

#### KV Cache effect

Each invocation appends its result to the Session history. Enabling the bundle changes the tool declarations.

## Known Limitations and Deferred Work

- The tool groups the published area attributes of the pinned vintage for map presentation. The generic classifier reads GeoJSON feature properties and inline series. Geometry calculation and scientific interpretation require separate validation.
