---
description: "Audited Queen and Rook contiguity and seeded global Moran inference."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-stat-pattern

English | [中文](README.zh.md)

## Summary

Audited Queen and Rook contiguity and seeded global Moran inference.

## Table of Contents

- [Usage](#usage)
- [Approve observations and choose weights](#approve-observations-and-choose-weights)
- [Read the result](#read-the-result)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin uses the published CPython 3.14 Linux x86-64 wheel lock. Install its dependencies into a dedicated directory outside the Session workspace with `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.cp314-linux-x86_64.lock`. Configure that canonical directory as `backendRoot` before enabling the plugin. The backend verifies all package versions and the lock identity. The Host uses its native local subprocess runtime and bubblewrap, with the source snapshot and Python environment mounted read-only and networking disabled. In `L1_OCI`, the worker loads and verifies dependencies in `/opt/venvs/stat-pattern` inside `gis-oci-cpu:v7`.

## Approve observations and choose weights

Register each dataset ID, workspace-relative GeoPackage path, layer, unique ID field and allowed numerical fields under `datasets`. The calling Session must have the configured `workspaceRoot`. Use finite 2D polygons with unique text or integer observation IDs. Queen weights use exact shared vertices. Rook weights use exact shared edges. Maintain consistent boundaries and vertex alignment when preparing polygons. Topological contiguity works with native coordinates, and an absent CRS identifier remains null in the receipt.

You can also register a GeoParquet path in `datasets`. Pass its configured ID, path, full `gis_format_decode` receipt, or compact `geoparquet` reference as `input_ref`. The tool verifies the supplied SHA-256 and records the reference in `decodedSources`. The pinned offline `gis-oci-sci:v9` image prepares the selected columns for PySAL. Set optional `memoryTierGiB` (1, 2 or 4) and `stagingBytes` on the plugin. For approved pattern extensions, call `gis_extension_run_operator` with an advertised tag such as `stat.pattern`.

`spatial.weights.inspect` reports counts, degree summaries, components, sampled island IDs, graph symmetry and weight symmetry. Set `row_standardize` to false for binary weights. `spatial.pattern.analyze` calculates global Moran’s I over the eligible observations. Invalid geometry and missing or nonfinite values are counted and excluded before constructing weights. Duplicate IDs, islands, constant fields and fewer than four eligible observations block inference.

## Read the result

Provide an explicit unsigned 32-bit seed and at least 99 permutations. The default is 999. The fixed null shuffles values over the eligible graph. The two-sided pseudo-p value counts permuted Moran values whose absolute deviation from the analytic null expectation is at least the observed deviation, with a reported floating-point tie tolerance. The reported value is `(extreme + 1) / (permutations + 1)`. The global test has one statistic and uses no multiple-testing correction.

An optional new `output_name` ending in `.json` writes the receipt into the approved workspace. The Host verifies the staged receipt and publishes it atomically without replacing an existing name. The canonical result gives the receipt hash, source hash, weights, backend versions and QC. The engine limits source bytes, feature and vertex counts, edge work, permutations, output size and elapsed time. Cancellation before publication drains the worker and discards staging. [SDK replay scenario](../../../snapshots/sdk/gis-stat-pattern/snapshot.yml)

## Dev Note

None.

## Verified readback

The worker cross-checks weights against sparse matrix rows and computes a separate Moran numerator before accepting the result. Set missing_policy to reject to require complete observations. The Session receipt binds facts to the exact JSON artifact when a file is requested and to the canonical in-memory statistics document for read-only results. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Polygon spatial association

#### What the model sees

`spatial.pattern.analyze` — The active weight and analysis tool schemas, a bounded result with graph or statistic summaries, and the path of a published receipt when requested.

#### Token effect

The tools return a bounded result without feature geometry, raw observation values or permutation arrays.

#### KV Cache effect

The enabled schemas join the request’s tool set. Results enter normal tool history.

## Known Limitations and Deferred Work

- This first release covers exact Queen and Rook contiguity and global Moran inference. Local Moran, Gi*, distance weights, KNN, KDE, spatial regression and raster hotspots are deferred. The design requires study-specific review of the observation units, boundary effects, choice of weights and the exchangeability assumption. The runtime remains limited to the published CPython and platform lock. Set `DSH_GIS_STAT_BACKEND_DIR` to the installed backend directory to enable the keyless replay scenario.
