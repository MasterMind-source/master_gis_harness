---
description: "Convert ASCII PLY triangle meshes and versioned 3D model packages."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-conversion

English | [中文](README.zh.md)

## Summary

Convert ASCII PLY triangle meshes and versioned 3D model packages.

## Table of Contents

- [Usage](#usage)
- [Register a mesh and frame](#register-a-mesh-and-frame)
- [Convert and read the package](#convert-and-read-the-package)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin uses the Assimp, CPython, GDAL and PROJ builds in the release's `lib/backend-profile.json`. The pinned Fedora 43 x86-64 Assimp RPM is `6.0.4-1.fc43`. The Host verifies the executable and library hashes. It runs the codec through the native local subprocess service with a read-only input snapshot and no network access. GIS plugin dependencies are zero.

## Register a mesh and frame

Register a workspace-relative PLY or `model.json` path with an approved asset ID, object ID, frame ID and SHA-256 revision. A PLY revision hashes the file, and a model revision hashes `model.json`. The reader checks the package members against their recorded identities. Create a real `runs` directory in the writable Session workspace, then give a fresh directory name as `output_dir`.

Use an explicitly right-handed XYZ frame with Y or Z up and units of metres or millimetres. A `LOCAL_UNREFERENCED` frame has no geographic coordinates or height reference. A `PROJECTED_ANCHORED` frame requires an approved two-axis, metre-based projected EPSG CRS, an easting/northing/height origin and a documented local height reference. The package records the full horizontal WKT and a row-major matrix acting on column vectors. Z-up maps XYZ to east, north and height. Y-up maps X, −Z and Y to east, north and height. Format conversion preserves the source coordinates and this frame.

## Convert and read the package

`three_d.convert` converts one ASCII PLY 1.0 triangle object to `three_d_model/1` or exports a registered package to ASCII PLY. The accepted PLY fields are XYZ (`float` or `double`), ordered optional `confidence` and `intensity` floats, triangle indices and safe header notes. Resource references, point clouds, nontriangular faces and other attributes are refused. Only `reject_loss` is enabled. The host validates the complete mesh and the Assimp readback against the requested coordinate error in metres.

The complete delivery includes `model.json`, `geometry.bin`, `mapping.json`, `losses.json`, `qc.json` and `receipt.json`. Little-endian Float64 XYZ values precede Uint32 zero-based triangle triples. The model identifies object and byte spans, geometry and mapping hashes, and frame. PLY export adds `mesh.ply` and keeps the coordinate and object sidecars. Use the complete delivery for geographic placement. The Host reads all coordinates and triangles back, verifies file hashes and publishes the directory atomically. The release exports the descriptor as `@deepseek-ai/dsh-gis-3d-conversion/model-contract.json`.

The surface adapter requires a single-band projected GeoTIFF with metre-based easting and northing axes. Elevation uses the registered height reference. The mesher preserves mask gaps, checks float32 triangles on readback and reports the maximum coordinate discrepancy in metres. The receipt identifies whether the metre unit came from the band or the surface registration.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. The rendered message includes the Session and call IDs and the artifact references needed to verify the card. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### Static 3D model conversion

#### What the model sees

`three_d.convert` — The tool schema, output package path, object and geometry counts, revision, coordinate discrepancy and limitations.

#### Token effect

The tool output is bounded. Coordinates, per-vertex properties and indices are stored in the delivery files.

#### KV Cache effect

The enabled tool schema joins the request's tool set. Results enter normal tool history.

## Known Limitations and Deferred Work

- The first release supports format conversion for this PLY profile. OBJ, GLB, CityJSON, frame changes, CRS and vertical datum transformations, repair and declared losses require separate acceptance. Successful geometry readback leaves scientific and solid validity `UNVERIFIED`. Set `DSH_GIS_MODEL_BACKEND_READY=1` on the pinned runtime to enable the keyless replay. [SDK replay](../../../snapshots/sdk/gis-3d-conversion/snapshot.yml)

Register a surface under `surfaces` with its ID, relative GeoTIFF path, SHA-256 and metre height reference to enable `three_d.convert_surface`. Pass that ID as `dataset_ref` and the file's SHA-256 as `revision`. The tool accepts a single-band north-up projected metre DEM or DSM, including a gridded point-cloud surface. It subsamples the grid to stay within the geometry budgets and 4 MiB GLB limit, preserving holes by omitting cells that span missing samples. The standalone untextured GLB stores coordinates in a local Z-up metre frame. The tool publishes under `assets/<output_dir>/`. Its receipt binds the file hash and counts to the source CRS, height reference and origin. The viewer uses these fields in its deployment approval.
