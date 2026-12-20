---
description: "Aggregate aligned GeoTIFF observations into audited NetCDF time cubes."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-time-cube

English | [中文](README.zh.md)

## Summary

Aggregate aligned GeoTIFF observations into audited NetCDF time cubes.

## Table of Contents

- [Usage](#usage)
- [Register observations and choose time bins](#register-observations-and-choose-time-bins)
- [Read the result](#read-the-result)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin uses the published CPython 3.14 Linux x86-64 wheel lock. From the extracted package, run `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.cp314-linux-x86_64.lock`. Set `backendRoot` to that canonical directory outside the Session workspace. The Host runs the locked backend through its native local subprocess service and bubblewrap with networking disabled and inputs mounted read-only. The plugin has zero dependencies on GIS plugins. In `L1_OCI`, the worker loads and verifies dependencies in `/opt/venvs/time-cube` inside `gis-oci-cpu:v7`.

## Register observations and choose time bins

Under `assets`, approve the workspace-relative GeoTIFF, band, UTC acquisition instant, variable, unit, measurement kind and the paired mask ID. Under `masks`, approve each corresponding one-band UInt8 GeoTIFF with pixels 0 or 1 and record its quality rule. Use north-up area pixels and matching dimensions, affine transform, supported explicit CRS, scale and offset throughout. The deployment owns the pairing and the data preparation.

`cube.aggregate_rasters` accepts the asset and QA IDs, band and matching RFC3339 acquisition instant of each observation. The fixed UTC window uses `[start,end)` and must divide evenly into whole-second steps. Choose `count` or equal-weight `mean` and give `min_valid`. Source NoData and invalid pixels are counted before QA rejection. A cube value is defined only at or above `min_valid`. The four support variables report the total, valid, QA-excluded and NoData observations per cell, including zero support in empty buckets.

## Read the result

Create a real `runs` directory in the writable Session workspace, then give an unused directory name as `output_dir`. The Host checks the NetCDF axes, values and support counts by reading them back, then publishes `cube.nc`, `qa.tif`, `qc.json` and `manifest.json` together. The manifest records source and mask hashes, QA rules, grid, time bounds and backend identity. Limits apply to observations, cells, buckets, bytes and elapsed time. Cancellation before publication drains the worker and discards staging. [SDK replay scenario](../../../snapshots/sdk/gis-time-cube/snapshot.yml)

The UInt16 QA GeoTIFF preserves the source grid. Each UTC bin contributes four bands in order (`n_total`, `n_valid`, `n_excluded_qa`, `n_nodata`). Band descriptions append the zero-based bin index. Zero is a count. The worker uses the projection databases bundled with the pinned wheels and checks the CRS, transform and every count before publication.

Use a workspace-relative path, a full `gis_format_decode` receipt, or a compact GeoTIFF reference in `asset_ref` and `qa_ref` in each observation. Registered IDs also work. A path must identify one registration. A compact reference carries `artifact_kind: "geotiff"` and one `path`/`sha256` pair, either directly or in `files[0]`. The recipe verifies the file digest before using it and records the verified reference and decoder metadata in `decodedSources`. Existing data approvals and scientific input requirements apply. Deployment config can set `memoryTierGiB` to 1, 2 or 4 and `stagingBytes` to a positive integer for the sandbox runner.

For a custom cube operator, call `gis_extension_run_operator` with `capability_tag: "time_cube"` to select a unique approved operator. When choosing an approved `extension_id` for this tag, omit `capability_tag`. Pass `snapshot_id` to pin the version, map the decoded artifact paths to aliases in `inputs`, and supply algorithm settings in `params`.

## Dev Note

None.

## Verified readback

The worker aggregates in acquisition order and keeps one running mean for each supported cell. The readback checks CF metadata, time bounds, values and support counts from the NetCDF and checks the matching QA GeoTIFF. The Session receipt binds bin, eligible observation and unsupported cell counts to cube.nc. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Aligned raster aggregation

#### What the model sees

`cube.aggregate_rasters` — The active tool schema and a result with variable, unit, time axis, support totals and paths to the cube, QA raster and manifest.

#### Token effect

The result size is bounded independently of the raster and time-axis size. Arrays are stored in the NetCDF artifact.

#### KV Cache effect

The enabled schema joins the request's tool set. Results enter normal tool history.

## Known Limitations and Deferred Work

- The first release ingests aligned GeoTIFF assets and computes count and equal-weight mean. Alignment, unit conversion, interval-weighted sums, point-event coverage and bin comparison are deferred. An analysis needs study-specific review of sampling coverage and the supplied QA rule. The scientific status is `UNVERIFIED`. Set `DSH_GIS_CUBE_BACKEND_DIR` to the installed backend directory to enable the keyless replay scenario.
