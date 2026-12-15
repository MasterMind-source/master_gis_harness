# GIS data handoff contracts

English | [中文](README.zh.md)

Version 1 handoff validation uses a contract identifier and explicit units, references, and quality fields. Run `node --test scripts/gis-data-contracts/contracts.test.mjs` with a local PROJ coordinate database. The validator resolves projected metre CRS definitions locally and refuses geographic or unresolved definitions.

| Contract | Plugins at the handoff | Required evidence |
| --- | --- | --- |
| D06 point clouds | pointcloud-io, pointcloud-processing, pointcloud-surface, ext-pdal | Projected horizontal CRS, vertical datum, metre units, XYZ bounds, LAS classification codes, positive point count |
| D04 network | network-build, network-route, network-access | Directed multigraph, prenoded topology, zero graph-build snap tolerance, cost in metres or seconds, reachable endpoints |
| D02 photogrammetry | photo-camera, photo-solver, photo-reconstruction, photo-ortho, photo-quality, ext-colmap, ext-opendronemap | Pixel intrinsics, model-specific distortion parameters, explicit camera frame, declared scale and control for georeferenced results, unverified accuracy |
| D01 GNSS positioning | ext-rtklib | GPST or UTC with leap-second metadata, position in metres, frame realization, ephemeris digest, base station identity for float or fixed quality |
| D01 GNSS observation | gnss-processing | GPS RINEX 2.11 observation receipt, source and inspection digests, coverage and epoch count |
| D03 adjustment | survey-adjustment, survey-engineering | Vertical datum, positive inverse variance weights or positive definite covariance, redundant degrees of freedom, full rank, chi-square and closure |
| D07 statistics | stat-interpolation, stat-pattern, stat-regression | Metric projected coordinates, aligned observations and weights, symmetry or row standardization, full design rank, uncertainty and a non-causal claim |

These handoff records specify what a caller must establish before treating existing dataset and receipt payloads as compatible across plugins. The native graph and 3D artifact formats remain owned by their existing producers. The contract suite validates the normalized records. The native tests under this directory also verify tool receipts and read published artifacts through a shared Cordis Session and ToolRuntime.

## Native verification

Build the host artifacts and set `GIS_HANDOFF_EVIDENCE_DIR` to a writable directory outside the checkout. Run the requested `*-runtime.mjs` files with `node --test` and the workspace resolver for the selected checkout. The test entry files name their fixture and runtime environment variables. Each run writes its workspace and artifacts to a fresh subdirectory.

The network test stages the producer's byte-identical graph bundle under the consumers' approved `assets/` path. The point-cloud test supplies an explicit survey reference for LAS without CRS metadata and adds projected GeoTIFF keys to a copy for the PDAL statistics adapter. The survey test converts engineering grid distances to leveling section lengths and joins horizontal and vertical outputs by control point ID. The GNSS test verifies the inspection receipt and prefix coverage. The photo and regression tests exercise their respective supported input profiles. The external adapter test requires an unprovisioned local test deployment and verifies that failed initialization registers no tools.
