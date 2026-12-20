# V9 hot-plug GIS extensions

English | [中文](README.zh.md)

Analyze trends in timestamped observations and validate satellite measurements against monitoring stations. Each example ships an unsigned `descriptor.json`, a standalone Python `payload/`, and a synthetic `observations.json` sample. Both operators use `gis.extension.invoke.v1` in the local `gis-oci-sci:v9` image with networking disabled.

## Run the examples

With the repository dependencies installed and the pinned scientific image available to the local OCI engine, run from the repository root.

```sh
cd examples/v9-extensions
python3 -B -m unittest discover -s tests -p test_numerics.py
node --import tsx/esm --test --test-concurrency=1 tests/lifecycle.test.mjs
```

The [lifecycle helper](lifecycle.mjs) loads each candidate with `loadExample(id)` and submits sample bytes with `trialExample(example, { params, inputs })`. Review the AST audit and trial results before passing the original receipt and the authenticated reviewer's decision to `confirmExample(example, trial, target, approval)`. The acceptance test supplies a fixture decision. In a regular workbench, discover the signed release by capability tag and call `gis_extension_run_operator` with the tag and its `snapshot_id`. Map the input alias `observations.json` to a workspace-relative file. Set `artifact` to `json` or `csv` and give the tool a new workspace-relative `output_dir` to publish the artifact.

## Long-term time series

`long-term-time-series` provides `rs.time_series`, `time_cube`, and `time_series.trend`. Supply 4–2,000 `observations` with a unique ISO `timestamp` including a UTC offset and a finite numeric `value` per row. Climatology groups by UTC month or, when `period` is supplied, by zero-based position within a fixed observation cycle. The series artifact includes anomalies and population-standardized z-anomalies. A zero-spread group has a null z-anomaly.

Slopes use elapsed days from the earliest observation. Theil–Sen uses exact pairwise slopes and the median residual intercept. Mann–Kendall uses tie correction and a continuity-corrected normal approximation at `alpha` (default 0.05). Segmented regression fits independent lines with at least `min_segment_length` observations each (default 3). Set it to 2 for a series with four or five observations. The zero-based breakpoint is the first observation after the split. Positive `delta_bic` favors the segmented fit with a penalty for the breakpoint. A zero-SSE fit yields null `delta_bic`.

## Spatiotemporal validation

`spatiotemporal-validation` provides `rs.quality` and `validation.spatiotemporal`. Supply `target` and `reference` arrays with an offset-bearing ISO `timestamp`, `lat` and `lon` in WGS84 degrees, and finite numeric `value`. Each reference row includes a `station_id`. For each target, the operator selects the closest reference time per station within the inclusive `time_tolerance_seconds` and `radius_m`. It chooses the earlier reading on time ties. Set `weighting` to `nearest`, `inverse_distance`, `gaussian` with `gaussian_sigma_m`, or `weights` with a station-to-weight map. The JSON artifact includes contributing stations and normalized weights. Both artifact formats contain timestamp, coordinates, target, reference, and error columns for charting.

Bias is target minus reference, and R2 is squared Pearson R. ubRMSE measures the population spread of the errors. Optional `triple_collocation` input contains three already aligned arrays `x`, `y`, and `z`. Triple collocation assumes mutually uncorrelated errors that are uncorrelated with the shared signal. It reports error SD in each source's units and linear SNR. Undefined metrics are null.

## Add an example

Add a sibling directory with a descriptor, a self-contained payload, and sample data. Reuse the lifecycle helper and add a numerical scenario to the [workbench test](tests/lifecycle.test.mjs). Keep the test and sample data outside the signed payload.
