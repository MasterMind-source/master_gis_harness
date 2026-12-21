# GIS research extensions

English | [中文](README.zh.md)

Use the root `lib/` library to analyze observations, resample grids, model spatial data, or decode sensor QA. The five research candidates ship unsigned descriptors, Python payloads and synthetic inputs for offline use.

For signed PyQGIS algorithms and graphical models, see the [QGIS Processing examples](qgis-custom-processing/README.md).

## Run the research samples

Use an installed checkout and the local `gis-oci-sci:v9` image. The workbench acceptance test reads the templates directly and supplies fixture approvals.

```sh
node --import tsx/esm --test --test-concurrency=1 scripts/gis-e2e/v9-phase1-extensions.test.mjs
```

### Activate from a Host action

Wire one **Activate** action to the following sequence. Use a trusted checkout, stage the selected `demo.json` sample, and keep the store, public PEM and private keystore outside the writable workspace.

1. Read the candidate's `descriptor.json` and choose a sample from `demo.json`. Call `runExtensionTrial({ source, descriptor, params, inputs })` with the sibling `payload/` as `source` and a byte map from `input_alias` to the contents of `input_file`.
2. Present the passing trial's audit and artifact readback to the authenticated reviewer. Keep the original in-process receipt and pass it with their approval to `confirmAndMountExtension({ storeRoot, keyDirectory, source, descriptor, trial, approval })`. The API signs and enables the reviewed snapshot.
3. Save the returned public PEM to the Host-controlled `publicKeyPath`. Set `extensions.storeRoot`, `extensions.trustDomain: local-authoring`, `extensions.publicKeyPath` and `extensions.revocationPublicKeyPath` in the workbench. For a default local store, both PEM paths point to the same file. Keep the sibling revocation log, checkpoint and floor with the Host trust state.
4. Resolve the active snapshot with `ExtensionSnapshotStore.resolveActive`. Use its ID and the signed manifest SHA-256 as `snapshot_id` and `expected_manifest_sha256`. Call `gis_extension_run_operator` with the extension ID and workspace-relative input paths keyed by alias, or call `gis_format_decode` with the template's `decode` fields and `codec_extension_id`. Choose a new workspace-relative `output_dir`.

## Research templates

Each linked template supplies sample parameters and input aliases. See the operator and codec sections below for input formats.

- [`long-term-time-series`](../../lib/operators/long-term-time-series/demo.json)
- [`spatiotemporal-validation`](../../lib/operators/spatiotemporal-validation/demo.json)
- [`conservative-grid-resampling`](../../lib/operators/conservative-grid-resampling/demo.json)
- [`spatial-ml-attribution`](../../lib/operators/spatial-ml-attribution/demo.json)
- [`cf-qa-scientific-codec`](../../lib/codecs/cf-qa-scientific-codec/demo.json)

## Long-term time series

`long-term-time-series` provides `rs.time_series`, `time_cube`, and `time_series.trend`. Use the input alias `observations.json`. A single connected DAG artifact uses the `source` alias.

- Supply 4–2,000 `observations` with unique ISO timestamps with UTC offsets and finite numeric `value` fields.
- Climatology groups by UTC month or zero-based cycle position when `period` is set. Zero spread yields a null z-anomaly.
- Theil–Sen uses exact pairwise slopes per elapsed day and the median residual intercept.
- Mann–Kendall uses tie and continuity correction with a normal approximation. The default `alpha` is 0.05.
- Segmented regression fits independent lines. The default `min_segment_length` is 3. Use 2 for four or five observations.
- The zero-based breakpoint starts the second segment. Positive `delta_bic` favors the segmented fit. Zero SSE yields null `delta_bic`.
- Set `artifact` to `json` or `csv` to publish the series with anomalies and population-standardized z-anomalies.

## Spatiotemporal validation

`spatiotemporal-validation` provides `rs.quality` and `validation.spatiotemporal`. Use the input alias `observations.json`. A single connected DAG artifact uses the `source` alias.

- Provide `target` and `reference` rows with offset-bearing ISO timestamps, WGS84 `lat` and `lon`, and finite `value`.
- Reference rows include `station_id`. The closest time per station wins within inclusive `time_tolerance_seconds` and `radius_m`.
- Time ties select the earlier observation. Choose `nearest`, `inverse_distance`, `gaussian` with `gaussian_sigma_m`, or station `weights`.
- Bias is target minus reference. R2 is squared Pearson R. ubRMSE is the population standard deviation of errors.
- Optional `triple_collocation` takes aligned `x`, `y`, and `z` arrays with mutually uncorrelated errors independent of the shared signal.
- Triple collocation reports error SD in source units and linear SNR. Undefined metrics are null.
- Both artifact formats contain chartable timestamp, coordinates, target, reference, and error. JSON also includes stations and weights.

## Conservative grid resampling

`conservative-grid-resampling` provides `raster.grid` and `resampling.conservative`.

- Stage [grid.json](../../lib/operators/conservative-grid-resampling/grid.json) with `epsg`, `bounds`, north-first row-major `values`, and `nodata`.
- For GeoTIFF, use `source.tif` with one numeric band up to 32 bits, north-up PixelIsArea tags, embedded EPSG, and optional NoData.
- Set `target_epsg`, `target_bounds` in west/south/east/north order, and one of `target_shape` or `target_resolution`.
- Shape is [rows, columns]. Resolution is [dx, dy] and must tile the bounds. Each grid is limited to 10,000 cells.
- The worker densifies cell edges and intersects footprints in a local ellipsoidal equal-area projection. Grids need continuous footprints.
- Target values are weighted by valid overlap area in m². The JSON includes `valid_area_m2` and coverage per cell. Empty cells are null.
- `source_integral` is clipped to the target footprint. `full_source_integral` covers all valid source cells.
- `relative_mass_error` divides the integral difference by the source integral of absolute values over the overlap.
- Reconstruct `target_integral` from values times valid area. Overall `valid_coverage` divides valid area by total target area.

## Spatial ML attribution

`spatial-ml-attribution` provides `stat.interpolation`, `geoai.tabular_ml`, and `geoai.attribution`.

- Map [kriging.json](../../lib/operators/spatial-ml-attribution/kriging.json) to `observations.json` and set `mode: "kriging"`.
- Use planar `coordinates` and `targets` in the same units. Samples must have unique coordinates and aligned `values`.
- `variogram` is `spherical` by default or `exponential`. The zero-nugget fit returns empirical bins, predictions, and variances.
- Map [attribution.json](../../lib/operators/spatial-ml-attribution/attribution.json) to `observations.json` and set `mode: "attribution"`.
- Supply planar `coordinates`, aligned `values`, and a map of named `covariates` columns. Coordinates become features `x` and `y`.
- Fixed-seed histogram gradient boosting reports fit and spatially blocked CV R2 and RMSE.
- Ranked `feature_importances` contains `feature`, mean held-out permutation `importance` in RMSE units, and `std`.
- Each `pdp` item contains `feature`, `grid_values`, and `average`. The arrays are the x and y data for `map.statistics.chart`.

## CF-NetCDF4 and HDF5 sensor QA codec

`cf-qa-scientific-codec` registers `netcdf` and `hdf5` and dispatches through `gis_format_decode`.

- Stage [sensor.nc](../../lib/codecs/cf-qa-scientific-codec/sensor.nc) or [sensor.h5](../../lib/codecs/cf-qa-scientific-codec/sensor.h5) under the trial alias `source`.
- For the creation trial, put `format`, `variable`, zero-based `time_slice`, and `crs` in `params.trial_selection`.
- In the workbench use explicit `codec_extension_id`, a snapshot pin, and top-level decode selectors as shown below.
- Data and QA use aligned [time, y, x] arrays with regular axes. NetCDF uses dimension coordinate variables and CF CRS metadata.
- HDF5 requires data attribute `epsg`. It uses root `x` and `y` datasets or names given by `x_coordinates` and `y_coordinates`.
- QA classes specify a bit offset, width, and accepted codes. Fill samples are masked before applying `scale_factor` and `add_offset`.
- The tiled Float64 GeoTIFF uses NaN NoData. The result records source digest, selectors, QA, packing, grid, and readback evidence.

```json
{
  "input_path": "sensor.nc",
  "output_dir": "sensor-results",
  "format": "netcdf",
  "codec_extension_id": "cf-qa-scientific-codec",
  "variable": "temperature",
  "time_slice": 1,
  "crs": "EPSG:4326",
  "level": "none",
  "target_grid": "native",
  "codec_params": { "qa_variable": "quality", "bit_offset": 2, "bit_width": 2, "keep_codes": [1] }
}
```

Add `snapshot_id` and `expected_manifest_sha256` from the approved release to pin the call.

## Add a research sample

Keep sample inputs and `demo.json` next to the descriptor. Put only signed worker files under `payload/`.
