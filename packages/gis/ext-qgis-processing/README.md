---
description: "Bounded QGIS Processing recipes for vectors and rasters."
kind: package-bundle
---

# QGIS Processing provider

English | [中文](README.zh.md)

## Summary

Bounded QGIS Processing recipes for vectors and rasters.

## Table of Contents

- [Usage](#usage)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Use `gis_ext_qgis_processing.run` to run a [builtin recipe](src/recipes.json) or a data-only recipe from a pinned GIS asset registry snapshot. The tool publishes a new GeoPackage for vectors or GeoTIFF for rasters. Centroids can fall outside source polygons and output feature IDs can change.

Configure Python with GDAL and `qgis_process` inside the [shared sandbox](../sandbox-runner/README.md). Pin the QGIS version and executable SHA-256. Native recipes disable Python and plugin loading. GDAL recipes require the QGIS Processing plugin from the approved runtime. The worker reopens the result before the sandbox publishes it to a new path.

## Interaction details

Supply a Session-relative source, a new output path, an `algorithmId`, and values in `parameters` keyed by QGIS parameter name. GeoPackages require an explicit `layer`. Clip and intersection recipes require `overlay` and `overlayLayer`. Use the digest advertised in the tool schema for builtin recipes. The original five-field centroids invocation with `allParts: false` selects that builtin digest automatically.

To admit recipe packs, mount with `assetRegistryRoot` set to the canonical registry directory and make the asset registry package available. Pass the exact `assetSnapshotDigest` and `recipeId` with the algorithm ID. Recipe manifests declare `engine: qgis-processing`. A pack can specify defaults and bounds for permitted parameters. The adapter applies its own parameter limits and independently rechecks the selected recipe bytes and digest in Python.

For [signed Processing extensions](../../../examples/v9-extensions/qgis-custom-processing/README.md), the sandbox runner verifies snapshots and revocations. Configure `extensionStoreRoot` and an independent Ed25519 public PEM at `extensionPublicKeyPath`, both outside the writable workspace. Set `GIS_SANDBOX_MODE=L1_OCI`. Select `qgis_script` or `qgis_model` as `algorithmId` and supply the active `extension_id` and exact `snapshot_id`. The host checks the signed inventory and audits the selected file before launch. The offline worker loads only that file from the read-only payload. A second worker verifies the output with OGR before publication. The receipt binds `extension_id`, `snapshot_id`, `manifest_sha256`, `artifact_kind` and `artifact_sha256` to the output metadata.

A disabled selection rejects execution with `EXTENSION_NOT_ACTIVE`. A revoked selection reports `EXTENSION_REVOKED` even when disabled. The host retains signed snapshot metadata for historical audit in both cases.

Before installation, the Host can [trial a candidate offline](../agent-plugin-creation/README.md) with exactly the fixed `adapter.py` and one `.py` script or `.model3` model. A temporary Ed25519 grant binds the private staging directory, manifest and revocation checkpoint. The trial uses the same artifact audit and independent OGR readback in offline OCI. It publishes no files and activates no snapshot.

Both kinds accept one projected GeoPackage layer in metres and a new GeoPackage path. The UTF-8 artifact limit is 256 KiB. Scripts use one `QgsProcessingAlgorithm` class with `INPUT`, `DISTANCE` (0.001–100000 metres) and `OUTPUT`. Models take no extra parameters. Export a single chain of up to 16 native children with one source and one sink. Remove the QGIS doctype before review. See the [audit rules](src/audit.py) for permitted imports, methods, child algorithms and bindings.

The structured receipt includes source and result identities, the snapshot and recipe hashes, and output readback checks. Refusals return through the native tool error path.

Hydrology recipes require PyQGIS, GDAL Python and NumPy inside the sandbox and accept a projected DEM in metres with up to 262,144 cells. Use a new directory path for `hydro:watershed_bundle` or `hydro:flow_routing`. The watershed bundle includes the filled DEM, D8 direction, upstream cell counts, basin labels, stream reaches and a JSON summary. The filled DEM retains the input’s elevation unit and any declared vertical datum. Set `INCLUDE_OUTLETS` to `true` to include outlet points. The routing recipe returns direction, accumulation and basins. Use `hydro:fill_sinks` for a GeoTIFF or `hydro:stream_network` for a GeoPackage.

`STREAM_THRESHOLD` counts upstream cells including the stream cell and defaults to 100. Flow directions use powers of two clockwise from east. An outlet has direction 0 and a NoData cell has direction 255. The DEM boundary and edges of NoData areas can drain out of the input grid.

The directory receipt lists each file's relative path, format, byte count, SHA-256 and readback metadata under `output.files`. The sandbox commits all verified files in one exclusive rename. A file verification failure leaves the destination absent.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_qgis_processing.run`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Each vector layer is limited to 10,000 two-dimensional features. Raster recipes accept north-up, single-band GeoTIFFs with up to 4,194,304 cells. Readback checks cover the published artifact. Scientific validation remains unverified.

When the host maps the tool to a GIS route, execution requires the current native route and an exclusive lease on the mapped target.
