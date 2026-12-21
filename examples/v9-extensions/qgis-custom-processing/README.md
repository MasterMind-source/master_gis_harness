# Custom QGIS Processing algorithms

English | [中文](README.zh.md)

Run two signed extensions with `gis_ext_qgis_processing.run`. Each reads a projected GeoPackage layer in metres and publishes a new GeoPackage.

- [Parcel setback zones](../../../lib/qgis/parcel-script/payload/zones.py) buffers each parcel by the base distance plus one tenth of the radius of a circle with the parcel's area. It preserves the parcel attributes.
- [Repaired centroids](../../../lib/qgis/parcel-model/payload/centroids.model3) chains `native:fixgeometries` and `native:centroids`. A centroid can lie outside its polygon.

## Use an approved snapshot

1. Review the [script descriptor](../../../lib/qgis/parcel-script/descriptor.json) or [model descriptor](../../../lib/qgis/parcel-model/descriptor.json) and its sibling `payload` directory. Keep the supplied `adapter.py` unchanged. It satisfies the v1 Python entry point and refuses generic operator calls. The signed `contract.kind` and `contract.artifact` select the Processing file.
2. On the trusted host, inspect the payload with `inspectExtensionPayload`. Bind the reviewer's approval to its exact `payload_sha256`, call `ExtensionSnapshotStore.publishSnapshot`, and select it with `ExtensionSnapshotStore.activate`. Keep signing keys outside the store and workspace.
3. Configure the [Processing provider](../../../packages/gis/ext-qgis-processing/README.md) with the Host-owned store and pinned public key. Confirm the active snapshot through `ExtensionSnapshotStore.resolveActive`.

Start with the [script request](../../../lib/qgis/parcel-script/demo.json) or the [model request](../../../lib/qgis/parcel-model/demo.json). Add the active `snapshot_id`, point `input` and `layer` at the projected parcel data, and use a fresh `output` path. Run in the local offline `gis-oci-cpu:v7` image.
