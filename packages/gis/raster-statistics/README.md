---
description: "Sample GeoTIFFs at field observations and summarize bands, masks and polygon coverage."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-statistics

English | [中文](README.zh.md)

## Summary

Sample local GeoTIFF bands at field observations or summarize stored pixel values across a grid, a mask or polygons. Each successful call writes a new JSON file with input hashes and returns its path, size and SHA-256. Point records stay in the file. The tools apply declared NoData and GDAL masks and exclude nonfinite values.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

Enable the disabled `gis-raster-statistics` row in a deployment profile. Configure an absolute Linux `python` path with GDAL, PROJ, GEOS, NumPy and libseccomp, canonical `trustedRoots` and all [resource limits](src/index.ts). The Session needs workspace write access. Use self-contained workspace files and a new ASCII relative `.json` output in an existing directory.

For `raster.sample_points`, choose one-based `bands`, a `raster`, a `table` path, `datasetRole`, `encoding` (UTF-8 or GB18030), geographic `tableEpsg` and `axisOrder` set to `lon_lat`. Map `columns.id`, `longitude` and `latitude` to exact trimmed headers, including spellings such as `Lan`. Supply `columns.measured` and `measuredUnit` together or omit both. CSV uses commas. TXT uses tabs when the header contains tabs and whitespace otherwise. Only TXT headers discard empty names. Keep one record per line. Blank lines count toward physical line numbers.

The `raster-samples/1` file binds the table and raster hashes to ordered `records`. Join by `(dataset_role, original_id)`. Each record retains `source_row` (header on line 1), `measured_value` and `measured_unit` (null when omitted), longitude and latitude, transformed x and y, and zero-based row and column. The inverse affine transform assigns coordinates to `[col,col+1) × [row,row+1)`. All occurrences of repeated IDs carry `duplicate_id`. Each band reports `OK`, `NODATA`, `OUT_OF_BOUNDS` or `PARSE_FAILURE` with a null value on failure. Exclude ambiguous and failed records before fitting.

Use `raster.band_statistics` for counts, sum, mean and range. An optional single-band `mask` selects valid nonzero pixel centers on the same grid. Excluded cells count as invalid. Optional `distribution` returns median, quantiles at the requested probabilities using `method: linear`, and standard deviation with `ddof` 0 for a population or 1 for a sample. Undefined estimates are null. Increasing `breaks` divide the histogram and square-metre class areas into matching bins including both tails. Equality enters the upper bin. Mask and distribution requests require north-up projected metre grids.

Use `raster.zonal_statistics` for exact intersection with valid 2D GeoPackage polygons in the same projected metre CRS as the north-up raster. Supply unique text or integer zone IDs. Count includes valid pixels with positive coverage. Sum and mean use fractional coverage. Area is in square metres.

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The worker transforms coordinates offline with OSR and reads private snapshots. Band statistics read bounded windows. Exact quantiles spill eight bytes per valid cell of one band to sandbox scratch and select ranks using fixed-size buffers. The scratch file is removed before the next band or publication. The worker returns `RESOURCE_LIMIT` if the spill exceeds available scratch space. Only zonal statistics intersect polygons. The worker checks input identity before exclusive publication. The host rechecks the output digest. After interruption inspect the destination before choosing a fresh name.

</details>

## Further Exploration

See the [model-visible schemas](tests/model-schema.snapshot.json) and [worker](src/backend.py).

## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The address-space budget applies above the cold native library footprint.

</details>

## Workflow execution

The statistics worker requests one CPU thread and a GDAL cache of at most 16 MiB. Its workflow outputs describe the statistics and sample reports.

## Model Experience

### Raster statistics and sampling

#### What the model sees

The model receives band or zone summaries. For `raster.sample_points` it receives file references, execution metadata and counts, including duplicate rows, parse failures, out-of-bounds points and per-band NoData counts.

#### Token effect

The three tool definitions have a fixed cost. Band and zone results grow with the requested groups and bins. Point receipts omit the individual observations.

#### KV Cache effect

The tool definitions remain stable across inputs. Changing arguments or report hashes changes the conversation from that call onward.

## Known Limitations and Deferred Work

- Results are `EXPLORATORY_ONLY`. The tools read stored values without calibration or resampling. Convert other formats and compute derived bands separately. The complete job must fit 64 KiB. Split large tables if their JSON output exceeds `maxOutputBytes`.
