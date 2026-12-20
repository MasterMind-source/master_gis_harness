# Custom QGIS Processing algorithms

English | [中文](README.zh.md)

Run two signed extensions with `gis_ext_qgis_processing.run`. Each reads a projected GeoPackage layer in metres and publishes a new GeoPackage.

- [Parcel setback zones](script/payload/zones.py) buffers each parcel by the base distance plus one tenth of the radius of a circle with the parcel's area. It preserves the parcel attributes.
- [Repaired centroids](model/payload/centroids.model3) chains `native:fixgeometries` and `native:centroids`. A centroid can lie outside its polygon.

## Run the examples

Use the repository's Node dependencies, local Docker, the offline `gis-oci-cpu:v7` image and QGIS `3.44.12-Solothurn` with matching host executable and GDAL Python bindings. Run from the repository root.

```sh
node --import tsx/esm --test --test-concurrency=1 packages/gis/ext-qgis-processing/tests/custom.test.mjs
```

The [test](../../../packages/gis/ext-qgis-processing/tests/custom.test.mjs) creates two square parcels, an ephemeral Ed25519 key and a private snapshot store. It supplies fixture approvals, signs and activates both payloads in separate cases, then checks the published geometry, CRS and hashes. The model produces points at (35, 35) and (90, 90). Test files and keys are removed afterwards.

## Use an approved snapshot

1. Review the [script descriptor](script/descriptor.json) or [model descriptor](model/descriptor.json) and its sibling `payload` directory. Keep the supplied `adapter.py` unchanged. It satisfies the v1 Python entry point and refuses generic operator calls. The signed `contract.kind` and `contract.artifact` select the Processing file.
2. On the trusted host, inspect the payload with `inspectExtensionPayload`. Bind the reviewer's approval to its exact `payload_sha256`, call `ExtensionSnapshotStore.publishSnapshot`, then activate the returned snapshot. Keep signing keys outside the store and workspace.
3. Configure the [Processing provider](../../../packages/gis/ext-qgis-processing/README.md) with the store and pinned public key. Replace the snapshot placeholder below with the active descriptor's `snapshot_id`.

```json
{
  "algorithmId": "qgis_script",
  "extension_id": "parcel-script",
  "snapshot_id": "<active script SHA-256>",
  "input": "input.gpkg",
  "layer": "polygons",
  "output": "zones.gpkg",
  "parameters": { "DISTANCE": 10 }
}
```

For the model, use `algorithmId: qgis_model`, `extension_id: parcel-model`, its own snapshot ID and a fresh output path. Omit `parameters`. A disabled or superseded snapshot requires a new active selection.
