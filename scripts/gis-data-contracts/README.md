# GIS data handoff contracts

Version 1 handoff validation uses a contract identifier and explicit units, references, and quality fields. Run `node --test scripts/gis-data-contracts/contracts.test.mjs` with a local PROJ coordinate database. The validator resolves projected metre CRS definitions locally and refuses geographic or unresolved definitions.

| Contract | Plugins at the handoff | Required evidence |
| --- | --- | --- |
| D06 point clouds | pointcloud-io, pointcloud-processing, pointcloud-surface, ext-pdal | Projected horizontal CRS, vertical datum, metre units, XYZ bounds, LAS classification codes, positive point count |
| D04 network | network-build, network-route, network-access | Directed multigraph, prenoded topology, zero graph-build snap tolerance, cost in metres or seconds, reachable endpoints |
| D02 photogrammetry | photo-camera, photo-solver, photo-reconstruction, photo-ortho, photo-quality, ext-colmap, ext-opendronemap | Pixel intrinsics, model-specific distortion parameters, explicit camera frame, declared scale and control for georeferenced results, unverified accuracy |
| D01 GNSS | gnss-processing, ext-rtklib | GPST or UTC with leap-second metadata, position in metres, frame realization, ephemeris digest, base station identity for float or fixed quality |
| D03 adjustment | survey-adjustment, survey-engineering | Vertical datum, positive inverse variance weights or positive definite covariance, redundant degrees of freedom, full rank, chi-square and closure |
| D07 statistics | stat-interpolation, stat-pattern, stat-regression | Metric projected coordinates, aligned observations and weights, symmetry or row standardization, full design rank, uncertainty and a non-causal claim |

These handoff records specify what a caller must establish before treating existing dataset and receipt payloads as compatible across plugins. The native graph and 3D artifact formats remain owned by their existing producers. The handoff validator is currently called by the contract suite.
