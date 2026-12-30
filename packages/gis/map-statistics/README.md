---
description: "Render statistical charts offline and classify numeric observations for thematic map legends."
kind: package-bundle
---

# Census area legends

English | [中文](README.zh.md)

## Summary

Render statistical charts offline and classify numeric observations for thematic map legends, including the pinned Census State Gazetteer.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Missing label glyphs return `CHART_FONT_REQUIRED` without publishing any files. Use an approved renderer with the required fonts or use equivalent supported labels and retain the original wording in the report.

`map.statistics.chart` comes with the `cartography-pro` pack. The `parcel-map` pack includes `cartography-pro`. Select one of these packs to use charts from a `gis-core` profile with `foundation`.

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

### Render a statistical chart

Native Linux mode renders offline in the CPU `L1_BWRAP` sandbox. Explicit `L1_OCI` mode renders offline with the pinned local `gis-oci-sci:v9` image. The `sci` image requires OCI. Use Matplotlib 3.10.x with the headless Agg backend, NumPy and Pillow. Install a supported CJK font such as Noto Sans CJK in the rendering environment for Chinese, Japanese or Korean labels. Discovery uses a fresh Doctor result to report core CPU sandbox readiness. The renderer checks its own dependencies during execution.

The renderer loads SciPy only for the Gaussian KDE and fitted normal curve in `error_distribution` with nonconstant residuals. That case returns `CHART_SCIPY_REQUIRED` when SciPy is missing.

Use a writable Session with a canonical `workspaceRoot` and an unused `runs/<name>` output path. On Linux the tool creates `runs/` if needed, rejects symlinked directories and refuses to overwrite an existing output. Provide inline `chart` data or a workspace `source`, a title and axis labels with units, and one or more distinct formats from `png`, `svg` and `pdf`. Optional `memoryTierGiB` (1, 2 or 4) and `stagingBytes` (positive bytes) set sandbox resource allowances.

```json
{"chart":{"type":"density_scatter","x":[1,2,3],"y":[1.2,1.9,3.1]},"title":"Temperature agreement","xLabel":"Reference (K)","yLabel":"Estimate (K)","formats":["png","svg","pdf"],"output":"runs/temperature-agreement"}
```

| Chart type | Input and interpretation |
| --- | --- |
| `line` | Aligned numeric `x` and `y` arrays or named `series`, each with its own `x` and `y`. Points connect in input order. |
| `bar` | Ordered `categories` and aligned `values` or named `series`, each with `values` for every category. |
| `scatter` | Aligned numeric `x` and `y` arrays or named `groups`, each with its own `x` and `y`. |
| `density_scatter` | At least two aligned `x` reference and `y` estimate values in the same units. A log-scaled Viridis hexbin shows sample counts, with a 1:1 reference and a least-squares fit where x varies. Pearson R and R² are null when either series is constant. Bias, RMSE and ubRMSE use residuals `y − x`. |
| `time_series` | One to eight named series. Each has strictly time-ordered `points` containing `date` and `value` (null leaves a gap), optional `band: {lower, upper}` and optional `climatology`. Dates are ISO calendar dates or timestamps with an offset, displayed in UTC. Set `trend: true` on a series to fit a line over its observed values. Supply up to eight `breakpoints` with `date` and optional `name`. |
| `box_plot` | One to twelve named `groups` of `values` in display order. Boxes show quartiles and median, whiskers extend to the last observations within 1.5 IQR and labels show sample counts. Enable `jitter` to show individual points or `showMean` to mark group means. |
| `error_distribution` | Signed `residuals` (estimate minus reference). A probability density histogram includes zero and mean markers. With nonzero dispersion, it adds a Gaussian KDE, fitted normal and mean ± one population standard deviation. The summary includes Bias, RMSE, ubRMSE, MAE and linearly interpolated P5/P50/P95. |
| `feature_importance` | Unique `features` with `name` and `importance`, plus optional `std` or both `ci_low` and `ci_high`. Standard deviation must be nonnegative and confidence bounds must bracket the value. Bars rank by decreasing importance. Set `signed: true` to rank by magnitude and color by sign. `top_k` limits the display to 1–30 bars, with up to 20 by default. `method` labels the attribution method. |
| `pdp` | A strictly increasing `grid_values` array of at least two feature values and aligned `average` predictions. Optional nonnegative `std` values shade mean ±1 SD. Up to 50 optional `ice_curves` show individual predictions in grid order. Optional `rug_values` show the observed feature distribution. Use the feature and target labels with their respective units. |

The chart takes up to 10,000 observations. A PDP counts the grid and ICE predictions toward that limit and accepts up to 10,000 rug values separately. Numeric values are finite and have magnitude at most `1e100`. Names must be distinct within each series, group or feature list. Bias is the mean residual. ubRMSE is the root mean square of residuals after subtracting bias.

The figures use Okabe–Ito colors and Viridis. PNG is rendered at 300 DPI, SVG keeps editable text and PDF embeds fonts. Before publishing, a separate offline verification run decodes PNG with a 10 million pixel limit and checks SVG for static content without scripts, external references or XML entity declarations. The tool also checks PDF signatures, output byte counts and SHA-256 digests, and verifies the read-back summary against the input. It publishes the requested `chart.<format>` files, `chart.json` and `receipt.json` as one directory. The receipt records output hashes and byte counts. Errors before publication leave the target absent. If publication or cleanup is uncertain, the tool reports that inspection is required.

On Linux, the publication guard holds the output parent directories open through the commit check and closes them when the transaction settles or guard setup fails.

#### Read observations from a workspace artifact

Supply `source` in place of inline `chart` to read a UTF-8 CSV, JSON or GeoJSON artifact on Linux. Give the chart `type`, a workspace-relative `path`, and the expected lowercase `sha256` when available. The tool accepts regular files up to 8 MiB and rejects traversal, symlinks in any path component and hard links. It hashes the original bytes and records the relative path, digest and byte count under `sourceArtifact` in `chart.json` and the receipt.

For JSON or GeoJSON, `selector` lists exact keys and zero-based array indexes that lead to a chart-shaped object, a table of object rows or a GeoJSON `FeatureCollection`. A `FeatureCollection` supplies one row per feature's `properties` object, in feature order. CSV uses comma-separated headers and supports quoted cells, up to 256 columns. Use `fields` to map canonical chart keys to literal object keys or CSV headers. Unmapped keys retain their canonical names. A table uses the following columns.

| Chart type | Row columns |
| --- | --- |
| `line` | `x`, `y`, optionally `series` |
| `bar` | `category`, `value`, optionally `series`. Use one row per category in each series. |
| `scatter` | `x`, `y`, optionally `group` |
| `density_scatter` | `x`, `y` |
| `time_series` | `date`, `value`, optionally `series`, `lower` and `upper`, and `climatology`. Without a series column, rows form one series in file order. |
| `box_plot` | `group`, `value` |
| `error_distribution` | `residual` |
| `feature_importance` | `name`, `importance`, optionally `std` or both `ci_low` and `ci_high` |
| `pdp` | `grid_values`, `average`, optionally `std` and `rug_values`. Use chart-shaped JSON for ICE curves. |

`source.options` accepts the applicable `method`, `top_k`, `signed`, `jitter` and `showMean` chart options. For time-series tables, `trend` applies to each series. Time-series rows stay in their original order within each series. The bridge keeps the source units and sign conventions.

```json
{"source":{"type":"density_scatter","path":"runs/upstream/residuals.json","selector":["records"],"fields":{"x":"measured","y":"predicted"}},"title":"Upstream observations","xLabel":"X","yLabel":"Y","formats":["svg"],"output":"runs/upstream-validation","memoryTierGiB":1}
```

## Dev Note

Statistical chart variants are defined in `src/chart-contract.ts`. `src/chart-source.ts` maps upstream results into that data model. `src/chart-worker.py` renders the figure and summary. `src/chart-runner.ts` owns staged execution and file and metadata validation.

## Model Experience

### Area classification legend

#### What the model sees

`map.statistics.area_legend` returns the selected field, rational thresholds, per-class counts and area sums, and references to the join table and receipt.

#### Token effect

One declaration and the selected legend bins enter the context. Per-geography rows stay in the TSV artifact. The generic tool adds one declaration and returns class counts, frequencies and artifact references.

#### KV Cache effect

Each invocation appends its result to the Session history. Enabling the bundle changes the tool declarations.

### Statistical chart

#### What the model sees

`map.statistics.chart` returns the chart type, sample counts or statistical metrics, verified file references and the receipt path. File-backed calls include the verified source identity.

#### Token effect

One declaration and the compact receipt enter the context. Chart bytes and file-backed observations stay in the workspace. Inline observations are part of the tool call.

#### KV Cache effect

The tool result becomes part of Session history.

## Known Limitations and Deferred Work

- The tool groups the published area attributes of the pinned vintage for map presentation. The generic classifier reads GeoJSON feature properties and inline series. Geometry calculation and scientific interpretation require separate validation.
- The chart consumes precomputed values. Estimating feature importance, partial dependence and ICE requires an upstream analysis.
